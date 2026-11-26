// Token usage of the bots and the subscription's limits, for the Mini App.
//
// Tokens come from the Claude CLI's own event stream. Its result event holds
// running totals per model for the process (every call, a subagent's and the
// CLI's own small ones too, with the real output count and the CLI's cost), so
// a turn is the difference from the totals at the end of the one before; only
// the first turn of a resumed session falls back to adding up the `assistant`
// events (its totals hold the whole session's history). The limits come with
// the API's answers (the CLI's rate_limit_event); between those, from the
// account usage endpoint Claude Code itself reads, with the box's login token.
// That endpoint is not documented and rate-limits hard, so it is asked only
// when no sample came for a while, and the page shows the last one with its age. All bots share one login, so the limits are
// one number for the whole account; a bot's share of the weekly limit is an
// estimate (see share()).
import { box } from './box.js';
import { bots, now, quota, usage, usageWatch, QuotaRow, UsageSum } from './db.js';

/** cacheWrite5m: the part of cacheWrite cached for 5 minutes (the rest is for an hour); cost: what the CLI itself counted, USD */
export interface Tokens { input: number; cacheWrite: number; cacheRead: number; output: number; cacheWrite5m?: number; webSearches?: number; cost?: number }

// USD per million tokens: input, cache write for an hour (2x input; a 5-minute
// write is 1.25x), cache read, output. A web search is $10 per thousand. The
// CLI's own cost is used when it gives one; this table is the fallback. A family row is the fallback for a model the
// table does not name.
const PRICES: [RegExp, [number, number, number, number]][] = [
  [/fable|mythos/, [10, 20, 0.25, 50]],
  [/opus-5-5/, [4, 8, 0.2, 20]],
  [/opus-4-[5-8]|opus-5/, [5, 10, 0.5, 25]],
  [/opus/, [5, 10, 0.5, 25]],
  [/sonnet-5/, [2, 4, 0.2, 10]],
  [/sonnet/, [3, 6, 0.3, 15]],
  [/haiku-5/, [0.1, 0.2, 0.01, 0.5]],
  [/haiku/, [1, 2, 0.1, 5]],
];

export function estimateCost(model: string, t: Tokens): number {
  const p = PRICES.find(([re]) => re.test(model))?.[1] ?? [3, 6, 0.3, 15];
  const w5 = Math.min(t.cacheWrite5m ?? 0, t.cacheWrite);
  return (t.input * p[0] + (t.cacheWrite - w5) * p[1] + w5 * p[0] * 1.25 + t.cacheRead * p[2] + t.output * p[3]) / 1e6 + (t.webSearches ?? 0) * 0.01;
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** A result event's running totals per model (`modelUsage`), or null when it has none. */
export function cliTotals(ev: any): Map<string, Tokens> | null {
  const mu = ev?.modelUsage;
  if (!mu || typeof mu !== 'object') return null;
  const out = new Map<string, Tokens>();
  for (const [key, u] of Object.entries<any>(mu)) {
    out.set(String(u?.canonicalModel || key), {
      input: count(u?.inputTokens), cacheWrite: count(u?.cacheCreationInputTokens), cacheRead: count(u?.cacheReadInputTokens), output: count(u?.outputTokens),
      cacheWrite5m: count(u?.cacheCreationEphemeral5mInputTokens), webSearches: count(u?.webSearchRequests), cost: count(u?.costUSD),
    });
  }
  return out;
}

/**
 * One turn: the totals now less those at the end of the turn before. A model
 * whose totals went down started again (a /clear resets them), so its totals
 * now are all this turn's.
 */
export function turnTotals(cur: Map<string, Tokens>, base: Map<string, Tokens>): Map<string, Tokens> {
  const keys = ['input', 'cacheWrite', 'cacheRead', 'output', 'cacheWrite5m', 'webSearches', 'cost'] as const;
  const out = new Map<string, Tokens>();
  for (const [model, c] of cur) {
    const b = base.get(model);
    if (!b || keys.some((k) => (c[k] ?? 0) < (b[k] ?? 0))) { out.set(model, c); continue; }
    const d = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } as Tokens;
    for (const k of keys) d[k] = k === 'cost' ? Math.max(0, (c.cost ?? 0) - (b.cost ?? 0)) : (c[k] ?? 0) - (b[k] ?? 0);
    out.set(model, d);
  }
  return out;
}

export interface RunInfo {
  botId: number; role: string; taskId: number | null; runId: string; chatId: number | null; trigger: string | null;
  /** null: the run threw before it had a result */
  ok: boolean | null;
  durationMs: number;
  /** the tokens are the CLI's own totals for the turn, not added up from its events */
  exact?: boolean;
}

/** claude.ts: one run is over; perModel holds what each model counted, calls how many API calls it made. */
export function recordRun(run: RunInfo, perModel: Map<string, Tokens>, calls = new Map<string, number>()): void {
  for (const [model, t] of perModel) {
    if (!t.input && !t.cacheWrite && !t.cacheRead && !t.output && !t.webSearches) continue;
    usage.add({
      bot_id: run.botId, role: run.role, task_id: run.taskId, model, input: t.input, cache_write: t.cacheWrite, cache_read: t.cacheRead, output: t.output,
      cost: t.cost ? t.cost : estimateCost(model, t),
      run_id: run.runId, chat_id: run.chatId, trigger: run.trigger, ok: run.ok === null ? null : run.ok ? 1 : 0, duration_ms: run.durationMs, calls: calls.get(model) ?? null,
      cache_write_5m: t.cacheWrite5m ?? null, web_searches: t.webSearches ?? null, exact: run.exact ? 1 : 0,
    });
  }
}

// ---------------------------------------------------------------------- limits
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CREDENTIALS = '/home/bot/.claude/.credentials.json';
const POLL_MS = 10 * 60_000;
const FRESH_MS = 5 * 60_000;
const WEEK_MS = 7 * 86400_000;
const SESSION_MS = 5 * 3600_000;
const WATCH_MS = 12 * 3600_000;
let backoffUntil = 0;
let polling: Promise<void> | null = null;

async function readToken(): Promise<string | null> {
  const stream = await box.getFile(CREDENTIALS).catch(() => null);
  if (!stream) return null;
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  const o = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.claudeAiOauth;
  // Claude Code refreshes the token whenever a bot runs; an expired one means nothing ran for a while.
  if (!o?.accessToken || (o.expiresAt && o.expiresAt < now())) return null;
  return String(o.accessToken);
}

const pct = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null);
const when = (v: unknown): number | null => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : null; };

/** One sample of the account's limits, or null when the answer has no weekly figure. */
export function parseLimits(d: any): QuotaRow | null {
  // The newer shape is a list of limits; the older top-level windows are the fallback.
  const limits: any[] = Array.isArray(d?.limits) ? d.limits : [];
  const week = limits.find((l) => l.kind === 'weekly_all') ?? null;
  const session = limits.find((l) => l.kind === 'session') ?? null;
  const weekPct = pct(week?.percent ?? d?.seven_day?.utilization);
  const weekResets = when(week?.resets_at ?? d?.seven_day?.resets_at);
  if (weekPct === null || weekResets === null) return null;
  const scoped = limits.filter((l) => l.kind === 'weekly_scoped' && pct(l.percent) !== null)
    .map((l) => ({ name: String(l.scope?.model?.display_name ?? l.scope?.surface ?? 'other'), pct: pct(l.percent) }));
  for (const [k, name] of [['seven_day_opus', 'Opus'], ['seven_day_sonnet', 'Sonnet']] as const) {
    if (!limits.length && pct(d?.[k]?.utilization) !== null) scoped.push({ name, pct: pct(d[k].utilization) });
  }
  return {
    at: now(), week_pct: weekPct, week_resets: weekResets,
    session_pct: pct(session?.percent ?? d?.five_hour?.utilization), session_resets: when(session?.resets_at ?? d?.five_hour?.resets_at),
    scoped: JSON.stringify(scoped),
  };
}

/**
 * One sample of the account's limits from the CLI's rate_limit_event, which
 * it takes from the headers of an API answer: utilization is a fraction there
 * and a reset time is in seconds. The event lists every window the account
 * has (no five_hour means no 5-hour limit), so nothing is carried over from
 * older samples. Null when it has no weekly figure.
 */
export function parseLimitEvent(info: any, t = now()): QuotaRow | null {
  const windows: Record<string, any> = { ...(info?.unifiedWindows ?? {}) };
  if (!info?.unifiedWindows && info?.rateLimitType && typeof info.utilization === 'number') windows[info.rateLimitType] = info;
  const share = (w: any): number | null => (typeof w?.utilization === 'number' && Number.isFinite(w.utilization) ? Math.max(0, Math.min(100, Math.round(w.utilization * 10000) / 100)) : null);
  const resets = (w: any): number | null => (typeof w?.resetsAt === 'number' && w.resetsAt > 0 ? w.resetsAt * 1000 : null);
  const week = windows.seven_day;
  if (share(week) === null || resets(week) === null) return null;
  const session = windows.five_hour;
  const scoped = Object.entries(windows)
    .filter(([k, w]) => k.startsWith('seven_day_') && share(w) !== null)
    .map(([k, w]) => ({ name: k.slice(10).charAt(0).toUpperCase() + k.slice(11), pct: share(w) }));
  return {
    at: t, week_pct: share(week)!, week_resets: resets(week)!,
    session_pct: share(session), session_resets: share(session) === null ? null : resets(session),
    scoped: JSON.stringify(scoped),
  };
}

/** claude.ts: a rate_limit_event came; the same figures again within a minute are not stored twice. */
export function recordLimitEvent(info: any): void {
  const s = parseLimitEvent(info);
  if (!s) return;
  const last = quota.latest();
  if (last && s.at - last.at < 60_000 && last.week_pct === s.week_pct && last.session_pct === s.session_pct && last.scoped === s.scoped) return;
  quota.add(s);
}

async function poll(): Promise<void> {
  if (now() < backoffUntil) return;
  const token = await readToken();
  if (!token) { backoffUntil = now() + POLL_MS; return; }
  const res = await fetch(USAGE_URL, {
    headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  }).catch((e) => { console.error('[usage] limits:', e.message); return null; });
  if (!res) { backoffUntil = now() + POLL_MS; return; }
  if (res.status === 429) { backoffUntil = now() + 60 * 60_000; console.error('[usage] limits: rate limited, next try in an hour'); return; }
  if (!res.ok) { backoffUntil = now() + POLL_MS; console.error(`[usage] limits: ${res.status}`); return; }
  const sample = parseLimits(await res.json().catch(() => null));
  if (!sample) { backoffUntil = now() + POLL_MS; console.error('[usage] limits: answer without a weekly figure'); return; }
  quota.add(sample);
}

/** Ask the endpoint if the last sample (from it or from a run) is older than five minutes; never waits long. */
export function freshen(): Promise<void> {
  const last = quota.latest();
  if (last && now() - last.at < FRESH_MS) return Promise.resolve();
  polling ??= poll().catch((e) => console.error('[usage]', e)).finally(() => { polling = null; });
  return Promise.race([polling, new Promise<void>((r) => setTimeout(r, 8000).unref())]);
}

/** index.ts: keep the limits fresh, and every twelve hours tell the owner what needs their eye (notify sends from the main bot). */
export function startUsagePoller(notify: (text: string) => void): void {
  freshen();
  setInterval(() => {
    freshen();
    usage.purge(); quota.purge();
    // the last look is in the database, so restarts neither skip it nor repeat it
    if (now() - usageWatch.last() < WATCH_MS) return;
    usageWatch.mark();
    const text = watchReport();
    if (text) notify(text);
  }, POLL_MS).unref();
}

// --------------------------------------------------------------------- summary
/**
 * How many points of a limit one dollar of the bots' work costs, from the
 * samples of a window that started empty: between two samples the limit moved
 * by some points and the bots spent some dollars. The owner's own Claude use
 * moves the limit too, so the lowest ratio over chunks that moved at least two
 * points is the least contaminated guess. Null until the samples show enough.
 */
function pointsPerDollar(windowStart: number, samples: { at: number; pct: number }[]): number | null {
  const pts = [{ at: windowStart, pct: 0 }, ...samples];
  let best: number | null = null;
  let i = 0;
  for (let j = 1; j < pts.length; j++) {
    const d = pts[j].pct - pts[i].pct;
    if (d < 2) continue;
    const cost = usage.costBetween(pts[i].at, pts[j].at);
    if (cost >= 0.05) { const k = d / cost; if (best === null || k < best) best = k; }
    i = j;
  }
  return best;
}

/** The same for the 5-hour limit, over every 5-hour window of the week's samples. */
function sessionPointsPerDollar(samples: QuotaRow[]): number | null {
  const windows: QuotaRow[][] = [];
  for (const s of samples) {
    if (s.session_pct === null || s.session_resets === null) continue;
    const w = windows[windows.length - 1];
    // the reported reset time wobbles by a few seconds between answers
    if (w && Math.abs(w[0].session_resets! - s.session_resets) < 60_000) w.push(s); else windows.push([s]);
  }
  let best: number | null = null;
  for (const w of windows) {
    const k = pointsPerDollar(w[0].session_resets! - SESSION_MS, w.map((s) => ({ at: s.at, pct: s.session_pct! })));
    if (k !== null && (best === null || k < best)) best = k;
  }
  return best;
}

const tokensOf = (r: UsageSum) => r.input + r.cache_write + r.cache_read + r.output;

/** A limit the bots alone would run out of before it resets at their pace ('over'), or nearly ('near': 80% of what is left). */
export interface LimitAlert {
  kind: 'week' | 'session';
  risk: 'over' | 'near';
  pct: number;
  resetsAt: number;
  /** points the bots burn per hour: this week's average for the weekly limit, this window's for the 5-hour one */
  pace: number;
  /** points they would need until the reset, and what is left */
  need: number;
  left: number;
}

export interface UsageSummary {
  quota: { at: number; week: { pct: number; resetsAt: number }; session: { pct: number; resetsAt: number } | null } | null;
  windowStart: number;
  /** points of the weekly limit per dollar; null while unknown */
  rate: number | null;
  botWeekCap: number;
  /** limits the bots' pace would exhaust, or nearly, before they reset; usually none */
  alerts: LimitAlert[];
  total: Share;
  today: { tokens: number; cost: number };
  /** hot: on pace for more of the weekly limit a week than one bot should take (BOT_WEEK_CAP) */
  bots: ({ id: number; name: string; hot: boolean } & Share)[];
  models: { model: string; tokens: number; cost: number; input: number; cacheWrite: number; cacheRead: number; output: number }[];
}
/** share: points of the weekly limit so far; perDay: the average a day so far, what to reserve for the bots */
interface Share { tokens: number; cost: number; share: number | null; perDay: number | null }

const HOUR_MS = 3600_000;
/** points of the weekly limit a week one bot may take before it is flagged to the owner */
export const BOT_WEEK_CAP = 3;
const NEAR = 0.8;
const riskOf = (need: number, left: number): LimitAlert['risk'] | null => (need > left ? 'over' : need >= NEAR * left ? 'near' : null);

/** The limits the bots alone would exhaust, or nearly, at their pace before the limit resets. */
function alerts(last: QuotaRow, windowStart: number, rate: number | null, t: number): LimitAlert[] {
  const out: LimitAlert[] = [];
  if (rate !== null && last.week_resets > t) {
    // the week's average so far, the first hours counted as six so a quick start does not read as a flood
    const pace = (rate * usage.costBetween(windowStart, t)) / (Math.max(t - windowStart, 6 * HOUR_MS) / HOUR_MS);
    const need = (pace * (last.week_resets - t)) / HOUR_MS;
    const left = 100 - last.week_pct, risk = riskOf(need, left);
    if (risk) out.push({ kind: 'week', risk, pct: last.week_pct, resetsAt: last.week_resets, pace, need, left });
  }
  const sessionRate = last.session_resets !== null && last.session_resets > t && last.session_pct !== null
    ? sessionPointsPerDollar(quota.since(windowStart)) : null;
  if (sessionRate !== null) {
    const start = last.session_resets! - SESSION_MS;
    const pace = (sessionRate * usage.costBetween(start, t)) / (Math.max(t - start, HOUR_MS / 2) / HOUR_MS);
    const need = (pace * (last.session_resets! - t)) / HOUR_MS;
    const left = 100 - last.session_pct!, risk = riskOf(need, left);
    if (risk) out.push({ kind: 'session', risk, pct: last.session_pct!, resetsAt: last.session_resets!, pace, need, left });
  }
  return out;
}

/** The block the Mini App shows. The main bot sees every bot, another bot only itself. */
export function summary(botId: number, fleet: boolean): UsageSummary {
  const last = quota.latest() ?? null;
  const t = now();
  // The limit is a fixed 7-day window that starts empty; without a sample, the last seven days.
  const windowStart = last && last.week_resets > t && last.week_resets - WEEK_MS < t ? last.week_resets - WEEK_MS : t - WEEK_MS;
  const rate = last ? pointsPerDollar(windowStart, quota.since(windowStart).map((s) => ({ at: s.at, pct: s.week_pct }))) : null;
  const days = Math.max(t - windowStart, 6 * HOUR_MS) / 86400_000;
  const round = (x: number) => Math.min(100, Math.round(x * 10) / 10);
  const share = (r: { tokens: number; cost: number }): Share => ({
    ...r, share: rate === null ? null : round(rate * r.cost), perDay: rate === null ? null : round((rate * r.cost) / days),
  });
  const mine = (r: UsageSum) => fleet || r.bot_id === botId;
  const rows = usage.between(windowStart, t).filter(mine);
  const dayStart = new Date(new Date(t).toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'Europe/Lisbon' }) + 'T00:00:00').getTime();
  const todayRows = usage.between(Math.max(dayStart, windowStart), t).filter(mine);
  const sum = (rs: UsageSum[]) => ({ tokens: rs.reduce((n, r) => n + tokensOf(r), 0), cost: rs.reduce((n, r) => n + r.cost, 0) });
  const names = new Map(bots.all().map((b) => [b.id, b.name]));
  const byBot = new Map<number, UsageSum[]>();
  for (const r of rows) byBot.set(r.bot_id, [...(byBot.get(r.bot_id) ?? []), r]);
  const byModel = new Map<string, UsageSum[]>();
  for (const r of rows) byModel.set(r.model, [...(byModel.get(r.model) ?? []), r]);
  return {
    quota: last ? {
      at: last.at, week: { pct: last.week_pct, resetsAt: last.week_resets },
      session: last.session_pct !== null && last.session_resets !== null ? { pct: last.session_pct, resetsAt: last.session_resets } : null,
    } : null,
    windowStart, rate, botWeekCap: BOT_WEEK_CAP,
    // the limits are the whole account's, so every bot's runs count here, whichever app asks
    alerts: last ? alerts(last, windowStart, rate, t) : [],
    total: share(sum(rows)),
    today: sum(todayRows),
    bots: fleet ? [...byBot].map(([id, rs]) => {
      const s = share(sum(rs));
      return { id, name: names.get(id) ?? `bot ${id}`, ...s, hot: s.perDay !== null && s.perDay * 7 > BOT_WEEK_CAP };
    }).sort((a, b) => b.cost - a.cost) : [],
    models: [...byModel].map(([model, rs]) => ({
      model, ...sum(rs),
      input: rs.reduce((n, r) => n + r.input, 0), cacheWrite: rs.reduce((n, r) => n + r.cache_write, 0),
      cacheRead: rs.reduce((n, r) => n + r.cache_read, 0), output: rs.reduce((n, r) => n + r.output, 0),
    })).sort((a, b) => b.cost - a.cost),
  };
}

// ----------------------------------------------------------------------- watch
const fmtPct = (x: number) => `${x >= 10 ? Math.round(x) : Math.round(x * 10) / 10}%`;
const fmtWhen = (ms: number) => new Intl.DateTimeFormat('en-GB', { timeZone: process.env.TZ || 'Europe/Lisbon', weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));

/** What the owner should hear about the usage, or null when all is well. */
export function watchReport(): string | null {
  const s = summary(bots.ensureMain().id, true);
  const lines: string[] = [];
  for (const a of s.alerts) {
    const what = a.kind === 'week' ? 'weekly limit' : '5-hour window';
    const pace = a.kind === 'week' ? `≈${fmtPct(a.pace * 24)} of it a day this week` : `≈${fmtPct(a.pace)} of it an hour in this window`;
    lines.push(`${a.risk === 'over' ? '🔴' : '🟠'} The ${what} is ${fmtPct(a.pct)} used and resets ${fmtWhen(a.resetsAt)}. At the bots' pace (${pace}) they alone need ≈${fmtPct(a.need)} until then and ${fmtPct(a.left)} is left: ${a.risk === 'over' ? 'they will be stopped before the reset unless they do less' : 'close to all of it, and your own Claude use comes on top'}.`);
  }
  for (const b of s.bots.filter((x) => x.hot)) {
    lines.push(`🔴 ${b.name} alone is on pace for ≈${fmtPct(b.perDay! * 7)} of the weekly limit a week (≈${fmtPct(b.perDay!)} a day), more than the ${BOT_WEEK_CAP}% a bot should take.`);
  }
  return lines.length ? `⚠️ Usage check\n\n${lines.join('\n\n')}\n\nThe figures are estimates; the Mini App has the details.` : null;
}
