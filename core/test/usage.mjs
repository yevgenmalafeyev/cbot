// Proves the usage figures the Mini App shows: tokens are added up per bot and
// model, cost follows the price table, a turn's tokens are the difference of
// the CLI's running totals, the account limits are read from both shapes of
// Claude's usage answer and from the CLI's rate_limit_event, and a bot's share of the weekly limit is
// estimated from this week's samples without counting the owner's own use.
//   docker exec -e DATA_DIR=/tmp/cbot-test cbot-core node /app/test/usage.mjs
// Nothing is sent anywhere and no Claude session is started.
import { bots, db, quota, usage, now } from '../dist/db.js';
import { cliTotals, estimateCost, parseLimitEvent, parseLimits, recordLimitEvent, recordRun, summary, turnTotals, watchReport } from '../dist/usage.js';

let failed = false;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`); if (!ok) failed = true; };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

db.exec('DELETE FROM usage; DELETE FROM quota;');
const main = bots.ensureMain();
db.prepare(`INSERT OR IGNORE INTO bots (slug, name, created_at) VALUES ('helper', 'Helper', ?)`).run(now());
const helper = bots.all().find((b) => b.slug === 'helper');

// ---- prices: the figure the CLI reported for one haiku call
check('haiku cost matches the CLI', near(estimateCost('claude-haiku-5-5', { input: 2, cacheWrite: 23034, cacheRead: 10532, output: 4 }), 0.00471432, 1e-8));
check('unknown opus falls back to the family', estimateCost('claude-opus-9', { input: 1e6, cacheWrite: 0, cacheRead: 0, output: 0 }) === 5);

// ---- recording: one run with two models
const run = (botId, role, taskId, extra = {}) => ({ botId, role, taskId, runId: `${role}-${botId}`, chatId: null, trigger: null, ok: true, durationMs: 4200, ...extra });
recordRun(run(main.id, 'task', 7), new Map([
  ['claude-sonnet-5-5', { input: 1000, cacheWrite: 0, cacheRead: 50000, output: 2000 }],
  ['claude-haiku-5-5', { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }],   // nothing counted: no row
]), new Map([['claude-sonnet-5-5', 3]]));
recordRun(run(helper.id, 'front', null, { chatId: 42, trigger: 'event: New mail', ok: false }), new Map([['claude-opus-5-5', { input: 10000, cacheWrite: 20000, cacheRead: 100000, output: 5000 }]]));
check('empty models are not stored', db.prepare('SELECT COUNT(*) AS n FROM usage').get().n === 2);
const logged = db.prepare('SELECT * FROM usage ORDER BY id').all();
check('a run\'s details are logged', logged[0].run_id === `task-${main.id}` && logged[0].calls === 3 && logged[0].ok === 1 && logged[0].duration_ms === 4200
  && logged[1].trigger === 'event: New mail' && logged[1].chat_id === 42 && logged[1].ok === 0 && logged[1].calls === null, JSON.stringify(logged));

// ---- limits: the current answer (a limits list) and the older one (top-level windows)
const resets = new Date(Date.now() + 3 * 86400_000).toISOString();
const sample = parseLimits({
  five_hour: { utilization: 28.0, resets_at: resets }, seven_day: { utilization: 25.0, resets_at: resets },
  limits: [
    { kind: 'session', group: 'session', percent: 28, resets_at: resets },
    { kind: 'weekly_all', group: 'weekly', percent: 25, resets_at: resets },
    { kind: 'weekly_scoped', group: 'weekly', percent: 19, resets_at: resets, scope: { model: { id: null, display_name: 'Fable' } } },
  ],
});
check('weekly figure from the limits list', sample?.week_pct === 25 && sample.session_pct === 28);
check('scoped limit named after its model', JSON.parse(sample.scoped)[0]?.name === 'Fable' && JSON.parse(sample.scoped)[0].pct === 19);
const old = parseLimits({ five_hour: { utilization: 2.0, resets_at: resets }, seven_day: { utilization: 1.0, resets_at: resets }, seven_day_opus: { utilization: 3.0, resets_at: resets } });
check('older shape still read', old?.week_pct === 1 && old.session_pct === 2 && JSON.parse(old.scoped)[0]?.name === 'Opus');
check('no weekly figure means no sample', parseLimits({ limits: [] }) === null && parseLimits(null) === null);

// ---- summary without any limit sample: last seven days, no share
let s = summary(main.id, true);
check('fleet view lists both bots', s.bots.length === 2 && s.bots[0].name === 'Helper', JSON.stringify(s.bots.map((b) => b.name)));
check('models are listed with their tokens', s.models.find((m) => m.model === 'claude-sonnet-5-5')?.tokens === 53000);
check('totals add up', s.total.tokens === 53000 + 135000 && near(s.total.cost, estimateCost('claude-sonnet-5-5', { input: 1000, cacheWrite: 0, cacheRead: 50000, output: 2000 }) + estimateCost('claude-opus-5-5', { input: 10000, cacheWrite: 20000, cacheRead: 100000, output: 5000 })));
check('share unknown without samples', s.rate === null && s.total.share === null && s.quota === null);
check('nothing to report without samples', s.alerts.length === 0 && !s.bots.some((b) => b.hot) && watchReport() === null);
const own = summary(helper.id, false);
check('a bot sees only itself', own.bots.length === 0 && own.total.tokens === 135000 && own.models.length === 1);

// ---- share: samples of a week where the bots spent $1 while the limit moved
// 10 points, and then the owner alone moved it another 30 points.
db.exec('DELETE FROM usage;');
const t = now();
const weekResets = t + 2 * 86400_000;
const start = weekResets - 7 * 86400_000;
const at = (hoursAfterStart) => start + hoursAfterStart * 3600_000;
const spend = (botId, when, cost) => db.prepare('INSERT INTO usage (bot_id, role, task_id, model, input, cache_write, cache_read, output, cost, at) VALUES (?, ?, NULL, ?, 0, 0, 0, 0, ?, ?)').run(botId, 'task', 'claude-opus-5-5', cost, when);
spend(main.id, at(1), 0.75);
spend(helper.id, at(2), 0.25);
quota.add({ at: at(3), week_pct: 10, week_resets: weekResets, session_pct: 5, session_resets: t + 3600_000, scoped: '[]' });
// the owner's own session: the limit moves, the bots spent nothing
quota.add({ at: at(20), week_pct: 40, week_resets: weekResets, session_pct: 50, session_resets: t + 3600_000, scoped: '[]' });
s = summary(main.id, true);
check('rate is the least contaminated chunk', s.rate === 10, String(s.rate));
check('fleet share follows the bots\' dollars', s.total.share === 10 && s.bots.find((b) => b.name === 'Main').share === 7.5 && s.bots.find((b) => b.name === 'Helper').share === 2.5, JSON.stringify(s.bots));
check('window starts where the weekly limit started', s.windowStart === start);
check('latest sample is shown', s.quota.week.pct === 40 && s.quota.session.pct === 50);

// ---- what to keep free for the bots: their points so far over the days so far (five here)
check('a day is the week\'s average so far', s.total.perDay === 2 && s.bots.find((b) => b.name === 'Main').perDay === 1.5, JSON.stringify(s.total));
check('no alert while the bots fit in what is left', s.alerts.length === 0, JSON.stringify(s.alerts));
check('0.5 points a day is 3.5 a week, over the 3 a bot may take', s.bots.find((b) => b.name === 'Helper').hot === true && s.bots.find((b) => b.name === 'Main').hot === true);
// $20 more: 210 points over five days, 84 more in the two days left, with 60 left
spend(helper.id, t - 3600_000, 20);
s = summary(main.id, true);
const wk = s.alerts.find((a) => a.kind === 'week');
check('weekly alert when the bots alone would run out', wk?.risk === 'over' && near(wk.need, 84, 0.01) && wk.left === 60, JSON.stringify(s.alerts));
const solo = summary(helper.id, false);
// Helper: $20.25 is 202.5 points over five days, ≈283 a week; Main: 7.5 points, 10.5 a week. Both over 3.
check('a bot over its share of the week is hot', s.bots.every((b) => b.hot), JSON.stringify(s.bots));
const report = watchReport();
check('the watch reports the limit and the bots', /weekly limit is 40% used/.test(report ?? '') && /Helper alone/.test(report ?? ''), report ?? 'null');
check('a bot\'s own app warns about every bot\'s pace', solo.alerts.some((a) => a.kind === 'week') && solo.total.perDay !== s.total.perDay);

// ---- the 5-hour window: calibrated on its own samples, judged on this window's pace
db.exec('DELETE FROM usage; DELETE FROM quota;');
const sessionResets = t + 2 * 3600_000;   // three hours into the window
quota.add({ at: t - 2 * 3600_000, week_pct: 1, week_resets: weekResets, session_pct: 10, session_resets: sessionResets, scoped: '[]' });
spend(main.id, t - 2.5 * 3600_000, 1);    // $1 moved the window 10 points: 10 points a dollar
s = summary(main.id, true);
check('no session alert at a slow pace', !s.alerts.some((a) => a.kind === 'session'), JSON.stringify(s.alerts));
spend(main.id, t - 600_000, 11);          // $12 in three hours: 40 points an hour, 80 more needed, 90 left
quota.add({ at: t - 60_000, week_pct: 2, week_resets: weekResets, session_pct: 10, session_resets: sessionResets + 5_000, scoped: '[]' });
s = summary(main.id, true);
check('near, not over, at 80 of the 90 left', s.alerts.find((a) => a.kind === 'session')?.risk === 'near', JSON.stringify(s.alerts));
spend(main.id, t - 300_000, 3);           // $15: 50 points an hour, 100 more needed
s = summary(main.id, true);
const ses = s.alerts.find((a) => a.kind === 'session');
check('session alert when the window would run out', ses?.risk === 'over' && near(ses.pace, 50, 0.5) && near(ses.need, 100, 0.5) && ses.left === 90, JSON.stringify(s.alerts));

// ---- a live process's turns: the CLI's running totals (as CLI 2.1.318 sends them), less the turn before
const mu = (i, o, r, w, c, extra = {}) => ({ modelUsage: { 'claude-haiku-5-5': { inputTokens: i, outputTokens: o, cacheReadInputTokens: r, cacheCreationInputTokens: w, costUSD: c, webSearchRequests: 0, cacheCreationEphemeral5mInputTokens: 0, canonicalModel: 'claude-haiku-5-5', ...extra } } });
const t1 = cliTotals(mu(2, 3, 649, 3035, 0.00061519)), t2 = cliTotals(mu(4, 6, 3949, 3453, 0.00073349));
const turn2 = turnTotals(t2, t1).get('claude-haiku-5-5');
check('a warm turn is the difference of the totals', turn2.input === 2 && turn2.output === 3 && turn2.cacheRead === 3300 && turn2.cacheWrite === 418 && near(turn2.cost, 0.0001183, 1e-9), JSON.stringify(turn2));
check('a fresh process\'s first turn is its totals', turnTotals(t1, new Map()).get('claude-haiku-5-5').cacheWrite === 3035);
check('totals after a /clear start again', turnTotals(cliTotals(mu(2, 3, 3068, 739, 0.00018018)), t2).get('claude-haiku-5-5').cacheRead === 3068);
check('no totals in an event without them', cliTotals({ type: 'result' }) === null && cliTotals(null) === null && cliTotals({ modelUsage: {} }).size === 0);
check('the model is named without a context suffix', [...cliTotals({ modelUsage: { 'claude-opus-5-5[1m]': { inputTokens: 1, canonicalModel: 'claude-opus-5-5' } } }).keys()][0] === 'claude-opus-5-5');
check('5-minute writes and web searches are priced', near(estimateCost('claude-sonnet-5-5', { input: 0, cacheWrite: 1e6, cacheRead: 0, output: 0, cacheWrite5m: 1e6, webSearches: 3 }), 2.5 + 0.03));
db.exec('DELETE FROM usage;');
recordRun(run(main.id, 'front', null, { exact: true }), turnTotals(t2, t1));
recordRun(run(main.id, 'front', null), new Map([['claude-haiku-5-5', { input: 2, cacheWrite: 0, cacheRead: 0, output: 1, webSearches: 2 }]]));
const rows = db.prepare('SELECT * FROM usage ORDER BY id').all();
check('an exact row keeps the CLI\'s cost', rows[0].exact === 1 && near(rows[0].cost, 0.0001183, 1e-9) && rows[0].cache_write_5m === 0, JSON.stringify(rows[0]));
check('a row from the events is priced here', rows[1].exact === 0 && rows[1].web_searches === 2 && near(rows[1].cost, estimateCost('claude-haiku-5-5', { input: 2, cacheWrite: 0, cacheRead: 0, output: 1, webSearches: 2 })), JSON.stringify(rows[1]));

// ---- limits from the CLI's rate_limit_event (as CLI 2.1.318 sends it)
db.exec('DELETE FROM quota;');
const ev = { status: 'allowed', resetsAt: 1794258000, rateLimitType: 'seven_day', overageStatus: 'rejected', isUsingOverage: false, unifiedWindows: { seven_day: { utilization: 0.44, resetsAt: 1794258000, status: 'allowed' } } };
const fromEv = parseLimitEvent(ev);
check('weekly figure from the event', fromEv?.week_pct === 44 && fromEv.week_resets === 1794258000_000 && fromEv.session_pct === null && fromEv.scoped === '[]', JSON.stringify(fromEv));
const full = parseLimitEvent({ unifiedWindows: { ...ev.unifiedWindows, five_hour: { utilization: 0.071, resetsAt: 1794200000 }, seven_day_opus: { utilization: 0.3, resetsAt: 1794258000 } } });
check('5-hour and per-model windows from the event', full.session_pct === 7.1 && full.session_resets === 1794200000_000 && JSON.parse(full.scoped)[0]?.name === 'Opus' && JSON.parse(full.scoped)[0].pct === 30, JSON.stringify(full));
check('older event shape still read', parseLimitEvent({ rateLimitType: 'seven_day', utilization: 0.5, resetsAt: 1794258000 })?.week_pct === 50);
check('no weekly window means no sample', parseLimitEvent({ status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: 1 } } }) === null && parseLimitEvent(undefined) === null);
recordLimitEvent(ev); recordLimitEvent(ev);
check('the same figures within a minute are stored once', db.prepare('SELECT COUNT(*) AS n FROM quota').get().n === 1 && quota.latest().week_pct === 44);

db.exec('DELETE FROM usage; DELETE FROM quota;');
console.log(failed ? '\nFAILED' : '\nall good');
process.exit(failed ? 1 : 0);
