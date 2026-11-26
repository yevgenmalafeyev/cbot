// External channels. A bot may also talk through a bridge: a separate process,
// one per bot and chat service (Google Chat today), that speaks that service,
// holds its credentials, and knows core only through the door in this file.
// Core keeps all of the bot's state and all of the rules: who may talk to it
// (the same gate as for Telegram), what a message becomes (the same turn of
// the same kind of session). The bridge turns the service's events into the
// few kinds handled below and carries out the few commands it is given.
//
// The rest of core sends through this module: each call is routed to
// Telegram or to a bridge by the chat's id (db.ts: isExternal), so agent.ts
// and the others never know where a chat is.
import { InlineKeyboard } from 'grammy';
import type http from 'node:http';
import crypto from 'node:crypto';
import { config } from './config.js';
import { BotRow, bots, channels, ChannelRow, chats, events, groupLog, isExternal, isOwner, knocks, messages, peerMsgs, peers, requests, now } from './db.js';
import type { SendOpts, EditOpts } from './telegram.js';
import * as tg from './telegram.js';
import * as agent from './agent.js';
import { neutralize } from './untrusted.js';
import { isAddressed } from './address.js';

// Telegram-only things the callers reach through here, so they import one module.
export { appHint, startBot, stopBot, stopAll, manager, mdToHtml, personName, mayAsk } from './telegram.js';
export type { SendOpts, EditOpts } from './telegram.js';

const log = (...a: unknown[]) => console.log('[channel]', ...a);
const ownerOr = (chat?: number) => chat ?? config.ownerId;
/** A service's message is 32,000 characters at most on Google Chat; a bit less, for the markup. */
const EXT_MAX = 30_000;
const SERVICE_NAMES: Record<string, string> = { gchat: 'Google Chat' };
export const serviceName = (channel: string) => SERVICE_NAMES[channel] ?? channel;
/** What the owner should know when the bot asks about a group on a service, or ''. */
const listenNote = (channel: string) => channel === 'gchat'
  ? 'On Google Chat I hear messages that do not tag me only once your Workspace admin has approved the bridge\'s read scope (the bridge\'s README says how); until then I hear mentions only.'
  : '';

// ================================================================== sending
export async function send(botId: number, text: string, opts: SendOpts = {}): Promise<number> {
  const chat = ownerOr(opts.chat);
  if (!isExternal(chat)) return tg.send(botId, text, opts);
  // one message per chunk, like Telegram: the reply on the first, the buttons under the last
  const parts = tg.chunks(tg.tidyLists(text || '…'), EXT_MAX);
  let lastId = 0;
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    const to = i === 0 && opts.replyTo ? peerMsgs.get(opts.replyTo) : undefined;
    const r = await command(botId, chat, {
      op: 'send', text: parts[i], buttons: last ? buttonsOf(opts.keyboard) : undefined,
      replyTo: to?.ext, replyThread: to?.thread ?? undefined,
    });
    lastId = peerMsgs.ensure(String(r.msg), r.thread ? String(r.thread) : null);
    messages.put(botId, chat, lastId, 'bot', parts[i]);
    if (chats.get(botId, chat)?.kind === 'group') groupLog.add(botId, chat, `${bots.get(botId)?.name ?? 'bot'} (you)`, parts[i], lastId, true);
  }
  return lastId;
}

export async function edit(botId: number, msgId: number, text: string, opts: EditOpts = {}): Promise<void> {
  const chat = ownerOr(opts.chat);
  if (!isExternal(chat)) return tg.edit(botId, msgId, text, opts);
  const ext = peerMsgs.get(msgId)?.ext;
  if (!ext) return;
  const tidy = tg.tidyLists(text);
  const body = tidy.length > EXT_MAX ? tidy.slice(0, EXT_MAX) + '…' : tidy;
  messages.put(botId, chat, msgId, 'bot', body);
  // as on Telegram, an edit without buttons takes the buttons away
  await command(botId, chat, { op: 'edit', msg: ext, text: body, buttons: buttonsOf(opts.keyboard) ?? [] });
}

/** Replace or remove the buttons under a message, leaving its text alone. */
export async function editMarkup(botId: number, msgId: number, keyboard?: InlineKeyboard, chat = config.ownerId): Promise<void> {
  if (!isExternal(chat)) return tg.editMarkup(botId, msgId, keyboard, chat);
  const ext = peerMsgs.get(msgId)?.ext;
  if (ext) await command(botId, chat, { op: 'markup', msg: ext, buttons: buttonsOf(keyboard) ?? [] });
}

export const remove = (botId: number, msgId: number, chat = config.ownerId): Promise<boolean> => {
  if (!isExternal(chat)) return tg.remove(botId, msgId, chat);
  const ext = peerMsgs.get(msgId)?.ext;
  return ext ? command(botId, chat, { op: 'delete', msg: ext }).then(() => true, () => false) : Promise.resolve(false);
};

/** Services without a typing indicator get none; the status message does that job. */
export const typing = (botId: number, chat = config.ownerId): Promise<unknown> => isExternal(chat) ? Promise.resolve() : tg.typing(botId, chat);

/** An acknowledgement that is not a message: a reaction on Telegram; a bare emoji in reply where a bot cannot react. */
export const react = (botId: number, msgId: number, emoji: '👍' | '👌', chat = config.ownerId): Promise<unknown> =>
  isExternal(chat) ? send(botId, emoji, { chat, replyTo: msgId }).then(() => {}, () => {}) : tg.react(botId, msgId, emoji, chat);

export const reactWith = (botId: number, chat: number, msgId: number, emoji: string): Promise<unknown> =>
  isExternal(chat) ? Promise.reject(new Error(`bots cannot react on ${serviceName(peers.get(chat)?.channel ?? '')}; write a short message instead`)) : tg.reactWith(botId, chat, msgId, emoji);

export const leaveGroup = (botId: number, chat: number): Promise<boolean> =>
  isExternal(chat) ? command(botId, chat, { op: 'leave' }).then(() => true, () => false) : tg.leaveGroup(botId, chat);

/** Bridged services get files as download links (gateway.ts, /d/<token>): a bot cannot upload there. */
export const canSendFiles = (chat: number) => !isExternal(chat);
export function sendDocument(botId: number, data: Buffer, filename: string, caption?: string, chat = config.ownerId): Promise<void> {
  if (isExternal(chat)) return Promise.reject(new Error('files reach this chat as links'));
  return tg.sendDocument(botId, data, filename, caption, chat);
}

/** The owner let the bot listen in a group on a service: the bridge subscribes to everything said there. */
export function groupListened(botId: number, chatId: number): void {
  if (isExternal(chatId)) command(botId, chatId, { op: 'subscribe' }, false).catch((e) => log(`subscribe ${chatId}:`, e.message));
}
export function groupRevoked(botId: number, chatId: number): void {
  if (isExternal(chatId)) command(botId, chatId, { op: 'unsubscribe' }, false).catch((e) => log(`unsubscribe ${chatId}:`, e.message));
}

type Button = { text: string; data?: string; url?: string };
/** Telegram's inline keyboard, as the bridge gets it: rows of buttons that either call back or open a link. */
function buttonsOf(kb?: InlineKeyboard): Button[][] | undefined {
  if (!kb) return undefined;
  return kb.inline_keyboard.map((row) => row.map((b: any) => ({
    text: String(b.text),
    ...(b.callback_data ? { data: String(b.callback_data) } : {}),
    // a Mini App button opens the same page in a plain browser (?app says "inside Telegram")
    ...(b.url ? { url: String(b.url) } : b.web_app ? { url: String(b.web_app.url).replace(/\?app$/, '') } : {}),
  })));
}

// ================================================================ transport
// Commands wait in memory for the bridge's next long poll; the result of one
// that was waited for comes back through /channel/results. Nothing is
// persisted: a message lost in a restart is lost, as on Telegram.
export interface Command {
  id: string; op: 'send' | 'edit' | 'markup' | 'delete' | 'leave' | 'subscribe' | 'unsubscribe';
  conv: { kind: 'person' | 'group'; ext: string }; text?: string; buttons?: Button[][]; replyTo?: string; replyThread?: string; msg?: string;
}
interface Bridge { queue: Command[]; waiters: Set<() => void>; results: Map<string, { resolve: (r: any) => void; reject: (e: Error) => void }> }
const bridges = new Map<string, Bridge>();
const bridge = (botId: number, channel: string): Bridge => {
  const key = `${botId}:${channel}`;
  let b = bridges.get(key);
  if (!b) { b = { queue: [], waiters: new Set(), results: new Map() }; bridges.set(key, b); }
  return b;
};
/** A bridge that polled in the last minutes is connected; one that did not would only make the caller wait. */
const STALE_MS = 3 * 60_000;
const RESULT_MS = 90_000;

function command(botId: number, chatId: number, cmd: Omit<Command, 'id' | 'conv'>, wait = true): Promise<any> {
  const peer = peers.get(chatId);
  if (!peer) return Promise.reject(new Error(`unknown chat ${chatId}`));
  const ch = channels.get(botId, peer.channel);
  if (!ch) return Promise.reject(new Error(`no ${serviceName(peer.channel)} bridge for this bot (/channel add ${peer.channel})`));
  if (!ch.seen_at || now() - ch.seen_at > STALE_MS) return Promise.reject(new Error(`the ${serviceName(peer.channel)} bridge is not connected`));
  const b = bridge(botId, peer.channel);
  const full: Command = { id: crypto.randomBytes(6).toString('base64url'), conv: { kind: peer.kind, ext: peer.ext }, ...cmd };
  b.queue.push(full);
  b.waiters.forEach((w) => w());
  if (!wait) return Promise.resolve({});
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { b.results.delete(full.id); reject(new Error(`the ${serviceName(peer.channel)} bridge did not answer`)); }, RESULT_MS);
    b.results.set(full.id, { resolve: (r) => { clearTimeout(timer); resolve(r); }, reject: (e) => { clearTimeout(timer); reject(e); } });
  });
}

/**
 * The bridge's long poll: whatever is queued, or nothing after ~25 s. A poll
 * whose connection went away (`signal`) stops waiting without taking anything,
 * so a command never goes to a response nobody reads.
 */
export function pollCommands(botId: number, channel: string, signal?: AbortSignal): Promise<Command[]> {
  const b = bridge(botId, channel);
  const take = () => b.queue.splice(0, b.queue.length);
  if (signal?.aborted) return Promise.resolve([]);
  if (b.queue.length) return Promise.resolve(take());
  return new Promise((resolve) => {
    const done = (items: Command[]) => { clearTimeout(timer); b.waiters.delete(wake); signal?.removeEventListener('abort', gone); resolve(items); };
    const wake = () => done(take());
    const gone = () => done([]);
    const timer = setTimeout(wake, 25_000);
    b.waiters.add(wake);
    signal?.addEventListener('abort', gone, { once: true });
  });
}

export function commandResult(botId: number, channel: string, r: { id: string; ok: boolean; msg?: string; thread?: string; error?: string }): void {
  const b = bridge(botId, channel);
  const p = b.results.get(String(r.id));
  if (!p) return;
  b.results.delete(String(r.id));
  if (r.ok) p.resolve(r); else p.reject(new Error(String(r.error || 'the bridge failed')));
}

// ===================================================================== door
// Called by internal.ts for every request that carries a bridge's token.
function raw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const bufs: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size > limit) { req.destroy(); reject(new Error('too large')); } else bufs.push(c); });
    req.on('end', () => resolve(Buffer.concat(bufs)));
    req.on('error', reject);
  });
}

export async function bridgeRequest(req: http.IncomingMessage, res: http.ServerResponse, ch: ChannelRow): Promise<void> {
  const reply = (code: number, obj: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const url = new URL(req.url ?? '/', 'http://x');
  const row = bots.get(ch.bot_id);
  if (!row) return reply(410, { error: 'the bot is gone' });
  try {
    if (req.method === 'PUT' && url.pathname === '/channel/file') {
      // a file or a voice message that came with a message: into the bot's inbox, or transcribed
      const name = (url.searchParams.get('name') || 'file').slice(-120);
      const data = await raw(req, 25 * 1024 * 1024);
      if (url.searchParams.get('voice')) {
        if (!config.groqKey) return reply(200, { error: 'voice messages are not set up (no transcription key)' });
        return reply(200, { text: await tg.transcribe(data, name) });
      }
      return reply(200, { path: await tg.saveToInbox(row, Date.now().toString(36), data, name) });
    }
    const body = JSON.parse((await raw(req, 4e6)).toString('utf8') || '{}');
    if (req.method === 'POST' && url.pathname === '/channel/hello') {
      const me = body.me && body.me.ext ? { ext: String(body.me.ext), name: String(body.me.name ?? '') } : undefined;
      channels.seen(ch.bot_id, ch.channel, me);
      log(`${row.slug}: ${ch.channel} bridge connected${me ? ` as ${me.name}` : ''}`);
      // every group it should hear: subscribing again is harmless, the bridge keeps one subscription per space
      for (const c of chats.forBot(row.id)) if (c.kind === 'group' && peers.get(c.chat_id)?.channel === ch.channel) groupListened(row.id, c.chat_id);
      return reply(200, { bot: { id: row.id, slug: row.slug, name: row.name } });
    }
    if (req.method === 'GET' && url.pathname === '/channel/commands') {
      channels.seen(ch.bot_id, ch.channel);
      const gone = new AbortController();
      req.on('close', () => gone.abort());
      return reply(200, { commands: await pollCommands(ch.bot_id, ch.channel, gone.signal) });
    }
    if (req.method === 'POST' && url.pathname === '/channel/results') {
      for (const r of Array.isArray(body.results) ? body.results : [body]) commandResult(ch.bot_id, ch.channel, r);
      return reply(200, {});
    }
    if (req.method === 'POST' && url.pathname === '/channel/admits') {
      // asked before the bridge fetches a message's files: nothing of a stranger's is stored or transcribed
      return reply(200, { ok: admits(row, ch, body.conv, body.from) });
    }
    if (req.method === 'POST' && url.pathname === '/channel/events') {
      for (const ev of Array.isArray(body.events) ? body.events : [body]) {
        await handleEvent(row, ch, ev).catch((e) => console.error(`[channel:${row.slug}]`, e));
      }
      return reply(200, {});
    }
    reply(404, { error: 'not found' });
  } catch (e: any) {
    console.error(`[channel:${row.slug}]`, e);
    reply(200, { error: e.message });
  }
}

// ================================================================ receiving
// What the bridge reports, with the service's own ids; core maps them to
// internal ones (db.ts: peers, peerMsgs) and then treats them as Telegram's.
interface Who { ext: string; name?: string; email?: string | null }
interface Conv { kind: 'person' | 'group'; ext: string; title?: string }
interface Attachment { name?: string; path?: string; text?: string; url?: string }
export type Event =
  | { kind: 'message'; conv: Conv; from: Who; msg: { ext: string; thread?: string; threadReply?: boolean }; text?: string; mentionsMe?: boolean; attachments?: Attachment[]; quoted?: { ext?: string; text?: string; fromExt?: string }; edited?: boolean }
  | { kind: 'reaction'; conv: Conv; from: Who; msg: { ext: string }; emoji: string }
  | { kind: 'button'; conv: Conv; from: Who; msg?: { ext: string }; data: string }
  | { kind: 'added'; conv: Conv; by?: Who }
  | { kind: 'removed'; conv: Conv };

const whoName = (w: Who) => `${neutralize(String(w.name || '')) || 'someone'}${w.email ? ` (${neutralize(String(w.email))})` : ''}`;

/** Would a message from this person in this conversation get through the gate in handleEvent? Reads only: nobody is recorded or asked about. */
export function admits(row: BotRow, ch: ChannelRow, conv?: Conv, from?: Who): boolean {
  if (!conv?.ext || !from?.ext) return false;
  if (conv.kind === 'group') {
    const g = peers.byExt(ch.channel, String(conv.ext));
    return !!g && g.kind === 'group' && !!chats.get(row.id, g.id);
  }
  if (conv.kind !== 'person') return false;
  const p = peers.byExt(ch.channel, String(from.ext));
  if (p && p.kind === 'person' && (isOwner(p.id) || ['member', 'owner'].includes(chats.get(row.id, p.id)?.kind ?? ''))) return true;
  // the owner's first message on this service: known by the email alone
  return !!from.email && config.ownerEmails.includes(String(from.email).toLowerCase());
}

export async function handleEvent(row: BotRow, ch: ChannelRow, ev: Event): Promise<void> {
  const service = serviceName(ch.channel);
  const conv = ev.conv;
  if (!conv?.ext || (conv.kind !== 'person' && conv.kind !== 'group')) return;
  const from: Who | undefined = 'from' in ev ? ev.from : undefined;
  const personId = from?.ext ? peers.ensure(ch.channel, 'person', String(from.ext), String(from.name ?? '').slice(0, 120), from.email ? String(from.email) : null) : null;
  const title = String(conv.title ?? '').slice(0, 120);
  const chatId = conv.kind === 'person' ? personId : peers.ensure(ch.channel, 'group', String(conv.ext), title);
  if (!chatId) return;

  if (ev.kind === 'added') {
    if (conv.kind !== 'group' || chats.get(row.id, chatId)) return;   // re-added to a group it already listens in
    await tg.knockGroup(row, chatId, title || conv.ext, ev.by ? whoName(ev.by) : null, listenNote(ch.channel), `${service} space`);
    return;
  }
  if (ev.kind === 'removed') {
    knocks.forget(row.id, chatId);
    if (chats.remove(row.id, chatId)) {
      events.add(row.id, `You were removed from the ${service} space "${title || conv.ext}" and no longer listen there.`);
      agent.enqueueFront(row.id, null);
    }
    return;
  }
  // Who gets through: allowed team members in their own chats, and groups the
  // owner chose. Everyone else is ignored without a reply, and the owner is
  // asked once about each newcomer (telegram.ts says why).
  if (conv.kind === 'person') {
    if (isOwner(personId) && chats.get(row.id, chatId)?.kind !== 'owner') chats.ensureOwner(row.id, chatId);
    if (!['member', 'owner'].includes(chats.get(row.id, chatId)?.kind ?? '')) {
      if (ev.kind === 'message' && from) await tg.knockMember(row, chatId, neutralize(String(from.name || '')) || 'Someone', from.email ? neutralize(String(from.email)) : '', `${service} id ${from.ext}`);
      return;
    }
  } else {
    if (title && title !== chats.get(row.id, chatId)?.title) chats.setTitle(row.id, chatId, title);
    if (!chats.get(row.id, chatId)) {
      if (ev.kind === 'message') await tg.knockGroup(row, chatId, title || conv.ext, null, listenNote(ch.channel), `${service} space`);
      return;
    }
  }
  if (!personId || !from) return;
  if (ev.kind === 'message') return message(row, ch, chatId, personId, from, ev);
  if (ev.kind === 'reaction') return reaction(row, chatId, personId, from, ev);
  if (ev.kind === 'button') {
    const [kind, id, arg] = String(ev.data ?? '').split(':');
    // the owner's buttons (approvals, help, who-may-talk-to-me) never go to a bridge; a stray tap is ignored
    if (['ap', 'hd', 'hc', 'tm'].includes(kind)) return;
    if (conv.kind === 'group' && !tg.mayAsk(row.id, chatId, personId)) return;
    await agent.handleButton(kind, id, arg);
  }
}

/** What a message answers: the message it quotes, or the bot's message in the thread it replies in. */
function replyTarget(botId: number, ev: Extract<Event, { kind: 'message' }>): number | undefined {
  if (ev.quoted?.ext) return peerMsgs.ensure(String(ev.quoted.ext));
  if (ev.msg.threadReply && ev.msg.thread) return peerMsgs.botMessageInThread(botId, String(ev.msg.thread));
  return undefined;
}

/** What a message said, for quoting it back to the model. */
function gist(botId: number, chatId: number, msgId: number, fallback?: string, max = 600): string {
  const text = messages.get(botId, chatId, msgId)?.text ?? (fallback ? neutralize(fallback) : '');
  return text ? `"${text.length > max ? text.slice(0, max) + '…' : text}"` : 'an earlier message';
}

async function message(row: BotRow, ch: ChannelRow, chatId: number, personId: number, from: Who, ev: Extract<Event, { kind: 'message' }>): Promise<void> {
  const group = chats.get(row.id, chatId)!.kind === 'group';
  const name = whoName(from);
  const mid = peerMsgs.ensure(String(ev.msg.ext), ev.msg.thread ? String(ev.msg.thread) : null);
  // What a team member types is theirs to say, not a control-service line.
  let text = neutralize(String(ev.text ?? ''));
  const notes: string[] = [];
  let kind = '';
  // files are in the bot's inbox already and voice messages transcribed: the bridge sent them through /channel/file first
  for (const a of ev.attachments ?? []) {
    if (a.text) { text = [text, neutralize(String(a.text))].filter(Boolean).join('\n'); notes.push('(transcribed from a voice message)'); kind = kind || '[voice message]'; }
    else if (a.path) { notes.push(`[system] ${name} sent a file, saved at ${a.path}`); kind = kind || `[file ${neutralize(String(a.name ?? ''))}]`; }
    else if (a.url) { notes.push(`[system] ${name} shared a file from Google Drive: ${neutralize(String(a.name ?? ''))} ${String(a.url)} (open it in the browser if it is needed)`); kind = kind || '[Drive file]'; }
  }
  if (ev.edited) { if (text) messages.put(row.id, chatId, mid, 'human', text); return; }   // as on Telegram: edits change the record, not the conversation
  const target = replyTarget(row.id, ev);

  if (!group) {
    // the few commands a team member has, as on Telegram
    const cmd = text.match(/^\/(\w+)/)?.[1]?.toLowerCase();
    if (cmd === 'new') { chats.setSession(row.id, chatId, null); await send(row.id, 'Started a fresh conversation.', { chat: chatId }); return; }
    if (cmd === 'start' || cmd === 'help') { await send(row.id, `${row.name} is online. Tell me what you need; /new starts a fresh conversation.`, { chat: chatId }); return; }
    if (!text && !notes.length) return;
    if (text) messages.put(row.id, chatId, mid, 'human', text);
    const replied = target !== undefined && requests.byMessage(row.id, chatId, target);
    if (replied && replied.kind === 'question' && text) { agent.resolveRequest(replied.id, text); await react(row.id, mid, '👌', chatId); return; }
    const context = target !== undefined
      ? `[system] ${name} replies to ${messages.get(row.id, chatId, target)?.who === 'human' ? 'their own earlier message' : 'your message'}: ${gist(row.id, chatId, target, ev.quoted?.text)}` : '';
    tg.batch(row, chatId, [context, text, ...notes].filter(Boolean).join('\n'), mid);
    return;
  }

  // A listened group: everything said is logged for the memory. A message
  // that addresses the bot, from someone who may, becomes a turn.
  const replyNote = target !== undefined ? `(replying to ${messages.get(row.id, chatId, target)?.who === 'bot' ? row.name : 'someone'}: ${gist(row.id, chatId, target, ev.quoted?.text, 80)}) ` : '';
  const line = `${replyNote}${[kind, text].filter(Boolean).join(' ')}`.trim();
  if (line) groupLog.add(row.id, chatId, name, line, mid);
  if (!tg.mayAsk(row.id, chatId, personId)) return;
  const tagged = !!ev.mentionsMe || (target !== undefined && messages.get(row.id, chatId, target)?.who === 'bot');
  let verdict: 'yes' | 'maybe' | 'no' = 'yes';
  if (!tagged) {
    if (!text.trim()) return;
    const g = chats.get(row.id, chatId)!;
    const recent = groupLog.recent(row.id, chatId, 13).filter((r) => r.msg_id !== mid);
    verdict = await isAddressed(bots.get(row.id)!, g, recent, name, text);
    if (verdict === 'no') return;
  }
  if (!text && !notes.length) return;
  if (text) messages.put(row.id, chatId, mid, 'human', text);
  const replied = target !== undefined && requests.byMessage(row.id, chatId, target);
  if (replied && replied.kind === 'question' && text) { agent.resolveRequest(replied.id, text); await react(row.id, mid, '👌', chatId); return; }
  const context = target === undefined ? '' : messages.get(row.id, chatId, target)?.who === 'bot'
    ? `[system] They reply to your message: ${gist(row.id, chatId, target, ev.quoted?.text)}`
    : `[system] They reply to someone's message (message id ${target}): ${gist(row.id, chatId, target, ev.quoted?.text)}`;
  const standing = isOwner(personId) ? 'the owner' : chats.get(row.id, personId)?.kind === 'member' ? 'a team member' : 'not on your team list';
  const how = tagged ? 'wrote to you in the group'
    : verdict === 'yes' ? 'wrote in the group, without tagging you, but it looks meant for you'
    : 'wrote in the group, without tagging you; it may be meant for you or for someone else';
  const hint = tagged ? '' : verdict === 'yes'
    ? '[system] Act on it as if you were tagged. If it turns out not to be for you after all, end with 👍 alone: nothing is sent then.'
    : '[system] If it is clearly for you, act on it. If you are not sure, ask in one short line whether it is for you, nothing more. If it is clearly not for you, end with 👍 alone: nothing is sent then.';
  tg.batch(row, chatId, [`${name} (${standing}) ${how} (chat_id ${chatId}, message id ${mid}):`, text, context, ...notes, hint].filter(Boolean).join('\n'), mid, !tagged);
}

/**
 * A reaction is the person's answer to a message, without a message of their
 * own. In a group one counts only on the bot's own message and only from a
 * listed member; the rest is the group's talk among itself.
 */
async function reaction(row: BotRow, chatId: number, personId: number, from: Who, ev: Extract<Event, { kind: 'reaction' }>): Promise<void> {
  const mid = peerMsgs.ensure(String(ev.msg.ext));
  const known = messages.get(row.id, chatId, mid);
  if (chatId !== personId && ((chats.get(row.id, personId)?.kind !== 'member' && !isOwner(personId)) || known?.who !== 'bot')) return;
  const emoji = neutralize(String(ev.emoji || '')).slice(0, 8) || 'an emoji';
  const target = !known ? 'an earlier message' : known.who === 'human' ? `their own message "${known.text}"` : `your message "${known.text}"`;
  const pending = requests.byMessage(row.id, chatId, mid);
  let note = '';
  if (pending?.kind === 'choice') {
    note = ` The buttons under it were: ${(JSON.parse(pending.payload).options as string[]).join(' | ')}.`;
    agent.dropChoices(row.id, chatId);
  } else if (pending) note = ' That message waits for a button tap or a reply, which a reaction does not replace.';
  events.add(row.id, `${whoName(from)} reacted ${emoji} to ${target}.${note}`, chatId);
  agent.enqueueFront(row.id, null, null, chatId);
}
