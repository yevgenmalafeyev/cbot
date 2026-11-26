// cbot-gchat: a bridge between one cbot and Google Chat. It pulls the Chat
// app's events from Pub/Sub, hands them to core, and carries out the commands
// core queues for it: send, edit, delete, leave, subscribe to a space. It
// holds the Google credentials and nothing of the bot's; who may talk to the
// bot and what happens with a message is decided in core.
import { PubSub, Message as PubSubMessage } from '@google-cloud/pubsub';
import { config, credentials } from './config.js';
import { core, Command, Result } from './core.js';
import { chat, events, ApiError, Message } from './google.js';
import { fromInteraction, fromSubscription } from './events.js';
import { markup, widgets } from './render.js';
/** How Chat reads the text we send; it is not in the updateMask of an edit (Google refuses that). */
const MARKUP = 'MARKUP_SYNTAX_CHAT';
import { load, save, state } from './state.js';

const log = (...a: unknown[]) => console.log('[gchat]', ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const topic = `projects/${config.projectId}/topics/${config.topic}`;

// ----------------------------------------------------------------- commands
/** A person's DM space: seen when they wrote, or looked up. */
async function dmSpace(user: string): Promise<string> {
  const known = state.dms[user];
  if (known) return known;
  const s = await chat.findDm(user);
  state.dms[user] = s.name; save();
  return s.name;
}

async function execute(c: Command): Promise<Result> {
  const space = c.conv.kind === 'person' ? await dmSpace(c.conv.ext) : c.conv.ext;
  switch (c.op) {
    case 'send': {
      // The text is Chat's own markup (render.ts), and Chat must be told so: apps made since 2026 parse text as Markdown by default,
      // where a single asterisk is italics, "• " starts no list, and lines without an empty line between them run together.
      const body: Record<string, unknown> = { text: markup(c.text ?? ''), markupSyntax: MARKUP };
      const w = widgets(c.buttons);
      if (w?.length) body.accessoryWidgets = w;
      // A reply quotes the message it answers and stays in the main view, as in Telegram.
      // Google allows a quote of a root message from a new root message only, and a quote of
      // a reply inside its own thread only; the quote needs the message's exact last-update time.
      let m: Message | undefined;
      const quoted = c.replyTo ? await chat.getMessage(c.replyTo).catch(() => undefined) : undefined;
      const inThread = quoted?.threadReply ? quoted.thread?.name : undefined;
      if (quoted) {
        m = await chat.createMessage(space, { ...body, quotedMessageMetadata: { name: quoted.name, lastUpdateTime: quoted.lastUpdateTime ?? quoted.createTime } }, inThread)
          .catch((e: Error) => { log(`quoting ${quoted.name}: ${e.message}; sending without the quote`); return undefined; });
      }
      m ??= await chat.createMessage(space, body, inThread);
      if (m.sender?.name && state.me?.ext !== m.sender.name) { state.me = { ext: m.sender.name, name: m.sender.displayName ?? '' }; save(); }
      return { id: c.id, ok: true, msg: m.name, thread: m.thread?.name };
    }
    case 'edit':
      await chat.patchMessage(c.msg!, { text: markup(c.text ?? ''), markupSyntax: MARKUP, accessoryWidgets: widgets(c.buttons) ?? [] }, 'text,accessoryWidgets');
      return { id: c.id, ok: true };
    case 'markup':
      await chat.patchMessage(c.msg!, { accessoryWidgets: widgets(c.buttons) ?? [] }, 'accessoryWidgets');
      return { id: c.id, ok: true };
    case 'delete':
      await chat.deleteMessage(c.msg!);
      return { id: c.id, ok: true };
    case 'leave':
      await dropSubscription(space);
      await chat.leave(space);
      return { id: c.id, ok: true };
    case 'subscribe':
      await ensureSubscription(space);
      return { id: c.id, ok: true };
    case 'unsubscribe':
      await dropSubscription(space);
      return { id: c.id, ok: true };
  }
}

async function commandLoop(): Promise<never> {
  for (;;) {
    try {
      const { commands } = await core.commands();
      for (const c of commands) {
        const r = await execute(c).catch((e: Error): Result => { log(`${c.op} ${c.conv.ext}: ${e.message}`); return { id: c.id, ok: false, error: e.message }; });
        await core.results([r]).catch((e) => log('result not delivered:', e.message));
      }
    } catch (e: any) {
      log('core:', e.message);
      await sleep(5000);
    }
  }
}

// ------------------------------------------------------------ subscriptions
// One per listened space, renewed before it expires. Needs the read scope a
// Workspace admin approved; without it Google answers 403 and the bot hears
// mentions only, which core tells the owner about.
const RENEW_BEFORE_MS = 90 * 60_000;

async function ensureSubscription(space: string): Promise<void> {
  const have = state.subscriptions[space];
  if (have) {
    const left = Date.parse(have.expireTime) - Date.now();
    if (left > RENEW_BEFORE_MS) return;
    try {
      const s = await events.renew(have.name);
      state.subscriptions[space] = { name: s.name, expireTime: s.expireTime ?? have.expireTime }; save();
      log(`renewed ${s.name} for ${space} until ${s.expireTime}`);
      return;
    } catch (e: any) {
      log(`renewing ${have.name}: ${e.message}; making a new one`);
      delete state.subscriptions[space]; save();
    }
  }
  // Google keeps one per target and event type per app: adopt an existing one rather than fail
  const existing = (await events.list(space, config.eventTypes[0]).catch(() => []))[0];
  const s = existing && existing.state !== 'DELETED' ? (existing.state === 'SUSPENDED' ? await events.reactivate(existing.name) : existing) : await create(space);
  state.subscriptions[space] = { name: s.name, expireTime: s.expireTime ?? new Date(Date.now() + 3600_000).toISOString() }; save();
  log(`listening in ${space} (${s.name}, until ${s.expireTime})`);
}

/** Reactions and edits may be refused where messages are not: fall back to messages alone. */
async function create(space: string) {
  try { return await events.create(space, config.eventTypes, topic); }
  catch (e) {
    const only = config.eventTypes.filter((t) => /\.message\.v1\.created$/.test(t));
    if (!only.length || only.length === config.eventTypes.length) throw e;
    log(`subscription with ${config.eventTypes.join(', ')} refused (${(e as Error).message}); trying messages only`);
    return events.create(space, only, topic);
  }
}

async function dropSubscription(space: string): Promise<void> {
  const have = state.subscriptions[space];
  if (!have) return;
  delete state.subscriptions[space]; save();
  await events.delete(have.name).catch((e) => { if (!(e instanceof ApiError && e.status === 404)) log(`deleting ${have.name}: ${e.message}`); });
  log(`no longer listening in ${space}`);
}

function renewLoop(): void {
  setInterval(() => {
    for (const space of Object.keys(state.subscriptions)) ensureSubscription(space).catch((e) => log(`subscription for ${space}: ${e.message}`));
  }, 10 * 60_000).unref();
}

// ------------------------------------------------------------------ inbound
async function inbound(m: PubSubMessage): Promise<void> {
  let evs;
  try {
    const type = m.attributes?.['ce-type'];
    const data = JSON.parse(m.data.toString('utf8') || '{}');
    evs = type ? await fromSubscription(type, m.attributes['ce-subject'] ?? '', data) : await fromInteraction(data);
  } catch (e: any) {
    // Google did not answer the check of the event: tried again for ten minutes, then given up
    if (e instanceof ApiError && (e.status === 0 || e.status === 429 || e.status >= 500) && Date.now() - m.publishTime.getTime() < 600_000) {
      log('could not check the event with Google, will retry:', e.message);
      m.nack();
      return;
    }
    log('unreadable event:', e.message);   // nothing to retry
    m.ack();
    return;
  }
  try {
    if (evs.length) await core.events(evs);
    m.ack();
  } catch (e: any) {
    log('core did not take the event, will retry:', e.message);
    m.nack();
  }
}

// --------------------------------------------------------------------- main
async function main(): Promise<void> {
  load();
  for (;;) {
    try {
      const { bot } = await core.hello(state.me);
      log(`connected to core as "${bot.name}" (${bot.slug})`);
      break;
    } catch (e: any) { log(`core: ${e.message}; retrying`); await sleep(5000); }
  }
  const pubsub = new PubSub({ projectId: config.projectId, credentials: { client_email: credentials.client_email, private_key: credentials.private_key } });
  const sub = pubsub.subscription(config.subscription, { flowControl: { maxMessages: 5 } });
  sub.on('message', (m: PubSubMessage) => { inbound(m).catch((e) => { log('inbound:', e.message); m.nack(); }); });
  sub.on('error', (e) => log('pubsub:', e.message));
  log(`pulling ${config.subscription} in ${config.projectId}`);
  renewLoop();
  await commandLoop();
}

// the message and the stack only: an HTTP client's error object carries the request, with its Authorization header
const brief = (e: any) => e?.stack ?? e?.message ?? String(e);
process.on('unhandledRejection', (e) => console.error('[gchat] unhandled rejection', brief(e)));
main().catch((e) => { console.error('[gchat] fatal', brief(e)); process.exit(1); });
