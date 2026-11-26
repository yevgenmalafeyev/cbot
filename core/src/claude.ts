// Starts Claude CLI sessions in the box and interprets their output stream.
//
// A task is one process: started with its prompt on stdin, gone when it
// answers. A chat's session (and a group's judge) is kept as a live process
// between turns instead: the CLI takes its turns over stdin (stream-json in
// and out), so a turn costs the API call alone and not the CLI's start, the
// MCP server's start and the reading of the transcript, which took 4-6 s of
// every turn in the box. The process goes after an idle while, when its
// system prompt or model changes, when it fails, or when there are too many;
// a turn then starts a new one that resumes the same session file, so nothing
// is lost either way.
import crypto from 'node:crypto';
import { box, RunExit } from './box.js';
import { BotRow, bots, newToken } from './db.js';
import { config } from './config.js';
import { cliTotals, recordLimitEvent, recordRun, Tokens, turnTotals } from './usage.js';

/** judge: a one-shot answer with no tools at all (address.ts) */
export type Role = 'front' | 'task' | 'review' | 'judge';
/** chatId: the Telegram chat a chat-facing session talks in (the owner's, a member's, a group's); null for tasks and reviews */
export interface RunContext { botId: number; role: Role; taskId: number | null; chatId: number | null }
/** token -> who is calling; lives exactly as long as the Claude process */
export const runTokens = new Map<string, RunContext>();

export interface ClaudeSpec {
  runId: string;
  /** review: a memory pass over a finished task; it may only read and edit files. judge: no tools */
  role: Role;
  bot: BotRow;
  taskId?: number;
  chatId?: number;
  /** for the usage log: what started a chat turn or a digest (a task's origin is on the task) */
  trigger?: string;
  model: string;
  systemPrompt: string;
  prompt: string;
  sessionId: string | null;   // with resume=false: null starts a new session
  resume: boolean;
  screen: boolean;
  onEvent?: (ev: any) => void;
}

export interface ClaudeResult {
  ok: boolean;
  /** the turn was cut by interruptTurn: there is no answer, and the session knows it was interrupted */
  interrupted: boolean;
  text: string;
  sessionId: string | null;
  limitHit: boolean;
  limitResetAt: number | null;
  sessionMissing: boolean;
  exit: RunExit;
}

// The chat-facing session only dispatches; work happens in tasks.
const FRONT_DISALLOWED = 'Bash,BashOutput,KillShell,Task,Agent,NotebookEdit';
// The review pass edits the memory file and skills, nothing else.
const REVIEW_DISALLOWED = `${FRONT_DISALLOWED},WebSearch,WebFetch,TodoWrite`;
const JUDGE_DISALLOWED = `${REVIEW_DISALLOWED},Read,Edit,Write,MultiEdit,Glob,Grep,LS`;

const LIMIT_RE = /usage limit|hit your limit|limit reached|rate limit|out of extra usage/i;
const ALIVE: RunExit = { code: null, signal: null, stderr: '' };

function parseLimitReset(text: string): number | null {
  const epoch = text.match(/\|(\d{10})\b/);
  if (epoch) return Number(epoch[1]) * 1000;
  return null;
}

/** One turn of a process: what its events said, until the result event. */
interface Turn {
  spec: ClaudeSpec;
  started: number;
  interrupted: boolean;
  resultEv: any;
  lastText: string;
  seenSession: string | null;
  /** model -> ids of the API calls seen (one call shows as one assistant event per content block, all with the same id) */
  ids: Map<string, Set<string>>;
  /** model -> tokens by the assistant events: exact for input and cache, a placeholder for output (the result event has the turn's real one) */
  seen: Map<string, Tokens>;
  finish: () => void;
}

/** A Claude process in the box: one turn for a task, many for a live session. */
interface Proc {
  /** bot:role:chat, for live sessions; null for a one-shot process */
  key: string | null;
  runId: string;
  token: string;
  model: string;
  promptHash: string;
  sessionId: string | null;
  turn: Turn | null;
  /** turns run one at a time, and a judge's /clear in between */
  chain: Promise<unknown>;
  /** waiting for the result event that ends a /clear */
  clearing: ((ev: any) => void) | null;
  /** turns taken on but not yet started: no idle clock while there are any */
  queued: number;
  done: Promise<RunExit>;
  exit: RunExit | null;
  retired: boolean;
  idle: NodeJS.Timeout | null;
  lastUsed: number;
  turns: number;
  /** the CLI's running totals per model at the last result, so a turn is the difference; null while unknown (a resumed session's are its whole history) */
  totals: Map<string, Tokens> | null;
}

/** the live sessions by key */
const warm = new Map<string, Proc>();

const promptHash = (spec: ClaudeSpec) => crypto.createHash('sha1').update(`${spec.model}\n${spec.screen ? 1 : 0}\n${spec.systemPrompt}`).digest('hex');
const userLine = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';
const label = (p: Proc) => p.key ?? p.runId;

function warmKey(spec: ClaudeSpec): string | null {
  if (!config.warmSessions) return null;
  if (spec.role === 'front' || spec.role === 'judge') return `${spec.bot.id}:${spec.role}:${spec.chatId ?? 0}`;
  return null;
}

export async function runClaude(spec: ClaudeSpec): Promise<ClaudeResult> {
  const key = warmKey(spec);
  if (!key) return turn(start(spec, null), spec);
  // A process that died between turns is only seen when its turn comes up: once more with a fresh one.
  for (let attempt = 0; ; attempt++) {
    const p = procFor(spec, key);
    const r = await new Promise<ClaudeResult | null>((resolve) => {
      p.chain = p.chain.then(async () => {
        if (p.exit && attempt === 0) { p.queued--; resolve(null); return; }
        resolve(await turn(p, spec));
        await afterTurn(p, spec);
      }).catch((e) => { console.error('[claude] turn', e); resolve(null); });
    });
    if (r) return r;
    if (attempt) return { ok: false, interrupted: false, text: 'the Claude process could not be started', sessionId: null, limitHit: false, limitResetAt: null, sessionMissing: false, exit: p.exit ?? ALIVE };
  }
}

/** The live process for a chat or judge, or a new one when there is none fit for this turn. */
function procFor(spec: ClaudeSpec, key: string): Proc {
  const hash = promptHash(spec);
  let p = warm.get(key);
  if (p && (p.exit || p.retired || p.promptHash !== hash || (spec.resume ? p.sessionId !== spec.sessionId : spec.role !== 'judge'))) {
    if (!p.exit) console.log(`[claude] ${key}: ${p.promptHash !== hash ? 'prompt changed' : 'session changed'}, restarting`);
    retire(p);
    p = undefined;
  }
  if (!p) {
    p = start(spec, key);
    warm.set(key, p);
    for (const q of [...warm.values()].filter((x) => x !== p && !x.turn && !x.queued).sort((a, b) => a.lastUsed - b.lastUsed)) {
      if (warm.size <= config.warmMax) break;
      console.log(`[claude] ${label(q)}: making room`);
      retire(q);
    }
  }
  if (p.idle) { clearTimeout(p.idle); p.idle = null; }
  p.lastUsed = Date.now();
  p.queued++;
  return p;
}

/** The process takes no new turns: it ends once the ones it has are over. */
function retire(p: Proc): void {
  p.retired = true;
  if (p.idle) { clearTimeout(p.idle); p.idle = null; }
  if (warm.get(p.key ?? '') === p) warm.delete(p.key!);
  if (!p.turn && !p.queued && !p.clearing && !p.exit) end(p);
}

function end(p: Proc): void {
  box.close(p.runId);
  setTimeout(() => { if (!p.exit) box.kill(p.runId).catch(() => {}); }, 10_000).unref();
}

/**
 * Cut the turn a chat's live process is in the middle of (the person spoke to
 * the bot again): the CLI stops the model, the turn ends with no answer, and
 * the session keeps a note that it was interrupted. The next turn follows at
 * once. False when no turn is running.
 */
export function interruptTurn(botId: number, chatId: number): boolean {
  const p = warm.get(`${botId}:front:${chatId}`);
  if (!p || !p.turn || p.exit || p.turn.interrupted) return false;
  p.turn.interrupted = true;
  box.send(p.runId, JSON.stringify({ type: 'control_request', request_id: newToken().slice(0, 12), request: { subtype: 'interrupt' } }) + '\n').catch(() => {});
  return true;
}

/** Drop a chat's live session (the chat was removed). */
export function dropSession(botId: number, chatId: number): void {
  for (const role of ['front', 'judge']) { const p = warm.get(`${botId}:${role}:${chatId}`); if (p) retire(p); }
}

function start(spec: ClaudeSpec, key: string | null): Proc {
  const token = newToken();
  runTokens.set(token, { botId: spec.bot.id, role: spec.role, taskId: spec.taskId ?? null, chatId: spec.chatId ?? null });
  const home = bots.home(spec.bot);
  const display = bots.display(spec.bot);
  const sessionId = spec.sessionId ?? crypto.randomUUID();

  const mcp = spec.role === 'review' || spec.role === 'judge' ? { mcpServers: {} } : {
    mcpServers: {
      cbot: {
        command: 'node',
        args: ['/opt/cbot/mcp/server.mjs'],
        env: {
          CBOT_CORE_URL: config.coreUrlFromBox,
          CBOT_RUN_TOKEN: token,
          CBOT_ROLE: spec.role,
          CBOT_SCREEN: spec.screen ? '1' : '0',
          CBOT_DISPLAY_N: String(display),
          CBOT_BOT_HOME: home,
        },
      },
    },
  };

  const args = [
    '-p', '--output-format', 'stream-json', '--verbose',
    ...(key ? ['--input-format', 'stream-json'] : []),
    '--model', spec.model,
    '--dangerously-skip-permissions',
    '--strict-mcp-config', '--mcp-config', JSON.stringify(mcp),
    '--append-system-prompt', spec.systemPrompt,
    ...(spec.role === 'front' ? ['--disallowedTools', FRONT_DISALLOWED] : spec.role === 'review' ? ['--disallowedTools', REVIEW_DISALLOWED] : spec.role === 'judge' ? ['--disallowedTools', JUDGE_DISALLOWED] : []),
    ...(spec.resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
  ];

  const p = {
    key, runId: spec.runId, token, model: spec.model, promptHash: promptHash(spec), sessionId,
    turn: null, chain: Promise.resolve(), clearing: null, queued: 0, exit: null, retired: false, idle: null, lastUsed: Date.now(), turns: 0,
    totals: spec.resume ? null : new Map(),
  } as Proc;
  p.done = box.run({
    id: spec.runId,
    args,
    cwd: home,
    env: {
      CBOT_BOT_HOME: home,
      ...(spec.screen ? { DISPLAY: `:${display}` } : {}),
      // Some tools wait for the owner for hours (help, approval, questions).
      MCP_TOOL_TIMEOUT: String(7 * 24 * 3600_000),
      MCP_TIMEOUT: '60000',
      ...(spec.role === 'front' ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: config.frontCompactWindow } : {}),
    },
    // a one-shot process reads its prompt from stdin; a live one its first turn, the rest are sent (box.send)
    stdin: key ? userLine(spec.prompt) : spec.prompt,
    keepOpen: !!key,
  }, (ev) => onEvent(p, ev)).catch((e): RunExit => ({ code: null, signal: null, error: `box: ${e.message}`, stderr: '' })).then((exit) => {
    p.exit = exit;
    runTokens.delete(token);
    if (warm.get(p.key ?? '') === p) warm.delete(p.key!);
    if (p.idle) { clearTimeout(p.idle); p.idle = null; }
    if (p.clearing) p.clearing(null);
    p.turn?.finish();
    if (key && !p.retired) console.log(`[claude] ${key}: process gone (${exit.error ?? exit.stderr.trim().split('\n').pop() ?? `exit ${exit.code}`})`);
    return exit;
  });
  return p;
}

function onEvent(p: Proc, ev: any): void {
  if (ev.type === 'rate_limit_event') { try { recordLimitEvent(ev.rate_limit_info); } catch (e) { console.error('[usage] limits', e); } }
  // a /clear starts a new session with its totals at nothing
  if (p.clearing) { if (ev.type === 'result') { p.totals = cliTotals(ev); p.clearing(ev); } return; }
  const t = p.turn;
  if (!t) return;
  if (ev.session_id) t.seenSession = ev.session_id;
  if (ev.type === 'result') { t.resultEv = ev; t.finish(); return; }
  if (ev.type === 'assistant') {
    for (const block of ev.message?.content ?? []) if (block.type === 'text' && block.text?.trim()) t.lastText = block.text;
    const u = ev.message?.usage, model = ev.message?.model, id = ev.message?.id;
    if (u && model && id) {
      const ids = t.ids.get(model) ?? new Set<string>();
      if (!ids.has(id)) {
        ids.add(id); t.ids.set(model, ids);
        const s = t.seen.get(model) ?? { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
        s.input += u.input_tokens ?? 0; s.cacheWrite += u.cache_creation_input_tokens ?? 0; s.cacheRead += u.cache_read_input_tokens ?? 0; s.output += u.output_tokens ?? 0;
        s.cacheWrite5m = (s.cacheWrite5m ?? 0) + (u.cache_creation?.ephemeral_5m_input_tokens ?? 0);
        s.webSearches = (s.webSearches ?? 0) + (u.server_tool_use?.web_search_requests ?? 0);
        t.seen.set(model, s);
      }
    }
  }
  t.spec.onEvent?.(ev);
}

/**
 * What a turn used, per model, when the CLI's totals cannot say (the first
 * turn of a resumed session: its totals hold the whole history). Input and
 * cache tokens come from the assistant events, one per API call (the same call
 * shows once per content block, all with one id). Their output count is a
 * placeholder, so the turn's real one from the result event is shared out in
 * its proportion.
 */
function tokensOf(t: Turn): Map<string, Tokens> {
  const real = t.resultEv?.usage?.output_tokens;
  if (typeof real !== 'number' || !t.seen.size) return t.seen;
  const shown = [...t.seen.values()].reduce((n, x) => n + x.output, 0);
  const out = new Map<string, Tokens>();
  for (const [model, x] of t.seen) out.set(model, { ...x, output: shown ? Math.round(real * x.output / shown) : Math.round(real / t.seen.size) });
  return out;
}

async function turn(p: Proc, spec: ClaudeSpec): Promise<ClaudeResult> {
  const started = Date.now();
  const cold = !p.turns;
  let ok: boolean | null = null;
  const t: Turn = { spec, started, interrupted: false, resultEv: null, lastText: '', seenSession: null, ids: new Map(), seen: new Map(), finish: () => {} };
  const done = new Promise<void>((resolve) => { t.finish = resolve; });
  if (p.key) p.queued--;
  if (p.idle) { clearTimeout(p.idle); p.idle = null; }
  p.turn = t;
  p.turns++;
  try {
    if (p.exit) t.finish();
    else if (p.key && p.turns > 1) await box.send(p.runId, userLine(spec.prompt)).catch((e) => { console.error(`[claude] ${label(p)}: send`, e.message); t.finish(); });
    await done;
    if (!p.key) await p.done;   // a one-shot process: its exit code and stderr say how it went, and its run id is free again
    const exit = p.exit ?? ALIVE;
    const text: string = (t.resultEv?.result ?? '').toString();
    const failed = !t.resultEv || t.resultEv.is_error || t.resultEv.subtype !== 'success';
    const errText = `${text}\n${exit.stderr}\n${exit.error ?? ''}`;
    const limitHit = failed && LIMIT_RE.test(errText);
    ok = !failed;
    if (p.key) console.log(`[claude] ${p.key}: ${cold ? 'cold' : 'warm'} turn ${((Date.now() - started) / 1000).toFixed(1)}s${failed ? ' failed' : t.interrupted ? ' interrupted' : ''}`);
    return {
      ok: !failed,
      interrupted: t.interrupted && !failed,
      text: failed ? (text || t.lastText || exit.error || exit.stderr.trim().split('\n').pop() || 'Claude exited without a result') : t.interrupted ? '' : text,
      sessionId: t.seenSession ?? (spec.resume ? spec.sessionId : null),
      limitHit,
      limitResetAt: limitHit ? parseLimitReset(errText) : null,
      sessionMissing: failed && /No conversation found/i.test(errText),
      exit,
    };
  } finally {
    const calls = new Map<string, number>();
    for (const [model, ids] of t.ids) calls.set(model, ids.size);
    try {
      const cur = cliTotals(t.resultEv);
      const exact = !!(cur && p.totals);
      const tokens = exact ? turnTotals(cur!, p.totals!) : tokensOf(t);
      if (t.resultEv) p.totals = cur;
      recordRun({ botId: spec.bot.id, role: spec.role, taskId: spec.taskId ?? null, runId: spec.runId, chatId: spec.chatId ?? null, trigger: spec.trigger ?? null, ok, durationMs: Date.now() - started, exact }, tokens, calls);
    } catch (e) { console.error('[usage] record', e); }
    p.turn = null;
    if (p.key && !ok) retire(p);
  }
}

/** Between the turns of a live process: a judge forgets (so each verdict stands alone), then the idle clock runs. */
async function afterTurn(p: Proc, spec: ClaudeSpec): Promise<void> {
  if (spec.role === 'judge' && !p.exit && !p.retired) {
    const reset = new Promise<any>((resolve) => { p.clearing = resolve; });
    const timer = setTimeout(() => p.clearing?.(null), 15_000);
    await box.send(p.runId, userLine('/clear')).catch(() => p.clearing?.(null));
    const ev = await reset;
    clearTimeout(timer);
    p.clearing = null;
    if (!ev || ev.is_error) { retire(p); return; }
  }
  if (p.retired) { if (!p.exit) end(p); return; }
  if (p.exit || p.queued) return;
  p.idle = setTimeout(() => { console.log(`[claude] ${label(p)}: idle, stopping`); retire(p); }, config.warmIdleMs);
}

// One-line description of what a session is doing, for the live status message.
const site = (url: unknown): string => { try { return new URL(String(url)).hostname.replace(/^www\./, ''); } catch { return 'opening a page'; } };

export function describeEvent(ev: any): string | null {
  if (ev.type !== 'assistant') return null;
  let line: string | null = null;
  for (const b of ev.message?.content ?? []) {
    if (b.type === 'text' && b.text?.trim()) line = '💬 ' + b.text.trim().split('\n')[0];
    if (b.type !== 'tool_use') continue;
    const i = b.input ?? {};
    const name: string = b.name.replace(/^mcp__cbot__/, '');
    // The owner reads this on their phone: say what is happening, not the command behind it.
    switch (name) {
      case 'Read': case 'Edit': case 'Write': line = '📄 working with files'; break;
      case 'WebSearch': line = `🔎 ${i.query ?? ''}`; break;
      case 'WebFetch': case 'open_url': line = `🌐 ${site(i.url)}`; break;
      case 'screenshot': case 'wait': line = '👀 looking at the screen'; break;
      case 'click': case 'move_mouse': case 'drag': case 'scroll': line = '🖱 working on the screen'; break;
      case 'type_text': case 'press_key': line = '⌨️ typing'; break;
      case 'type_secret': line = `🔑 entering ${i.name ?? 'a secret'}`; break;
      case 'request_help': case 'ask_user': case 'request_approval': case 'request_secret': line = '⏸ waiting for you'; break;
      case 'search_tasks': case 'read_task': line = '🧠 recalling earlier work'; break;
      default: line = name.startsWith('mail_') ? '✉️ working with mail' : '⚙️ working';
    }
  }
  return line && (line.length > 160 ? line.slice(0, 157) + '…' : line);
}
