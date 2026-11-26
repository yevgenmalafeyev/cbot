// Telegram side: one grammY instance per bot. Every bot talks with the owner in
// their private chat. The owner can also let team members talk to a bot in
// their own chats, and have it listen in groups (the `chats` table): there it
// remembers what is said and answers when it is addressed.
import { Bot, Context, InlineKeyboard, InputFile } from 'grammy';
import type { Message, UserFromGetMe } from 'grammy/types';
import path from 'node:path';
import { config } from './config.js';
import { BotRow, bots, channels, chats, db, events, groupLog, isOwner, knocks, messages, requests, secrets, tasks } from './db.js';
import { box } from './box.js';
import { multilingual, speak, speechReady } from './speech.js';
import { neutralize } from './untrusted.js';
import { isAddressed } from './address.js';
import * as agent from './agent.js';
import { botManaged, setPhoto, siblings } from './fleet.js';

const instances = new Map<number, Bot>();
/** both the update and the service message announce a new managed bot; handle it once */
const seenManaged = new Set<number>();
const api = (botId: number) => {
  const b = instances.get(botId);
  if (!b) throw new Error(`bot ${botId} is not running`);
  return b.api;
};

// ------------------------------------------------------------------ Mini App
// Every bot has a web version (gateway.ts, /a/<slug>). The Open button next to
// the message field is set here; the one in the chat list exists only for a
// bot with a Main Mini App, which only @BotFather can set, so the owner is
// told how, once per bot.
try { db.exec('ALTER TABLE bots ADD COLUMN app_hinted INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
export const appUrl = (row: BotRow) => `${config.publicUrl}/a/${row.slug}`;
/** The one-time instruction for the chat-list Open button; taking it counts as giving it. */
export function appHint(row: BotRow, username: string): string {
  db.prepare('UPDATE bots SET app_hinted = 1 WHERE id = ?').run(row.id);
  return `For an **Open** button on @${username} in the chat list: in @BotFather choose this bot → Bot Settings → Configure Mini App → enable it with this address:\n\`${appUrl(row)}\``;
}

// ---------------------------------------------------------------- formatting
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const SP = '[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u205f\\u3000]';   // a space, a tab, or the no-break, narrow, thin and other Unicode spaces models sometimes write
/** A bullet glyph between spaces inside a line: "a • b", "a · b", "a ● b". */
const INLINE_BULLET = new RegExp(`${SP}+[•·∙●◦▪‣⁃]${SP}+`, 'g');
/** "2. b" inside a line, as items of a numbered list come out when run together. */
const INLINE_NUMBER = new RegExp(`${SP}+(\\d{1,2})[.)]${SP}+(?=\\S)`, 'g');
const LIST_LEAD = new RegExp(`^${SP}*(?:[-*•·∙●◦▪‣⁃]|\\d{1,2}[.)])${SP}+`);

/**
 * What the model wrote, laid out for a chat screen: list items run together in
 * one line ("a • b • c", "1. a 2. b 3. c") get a line each, and a Markdown
 * table, which no chat shows, becomes a header line and a line per row. Code
 * blocks are left alone. Every message goes through here before Telegram or a
 * bridge renders it.
 */
export function tidyLists(md: string): string {
  const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  return md.split(/(```[\s\S]*?```)/).map((part, i) => i % 2 ? part : part
    .replace(new RegExp(`^(${SP}*)[·∙●◦▪‣⁃](?=${SP})`, 'gm'), '$1•')   // one bullet glyph at the start of an item
    .replace(/^.*\S.*$/gm, (line) => {
      const lead = line.match(LIST_LEAD)?.[0] ?? '';
      const rest = line.slice(lead.length);
      // one " • " inside a sentence is a separator, not a list; in an item it is the next item
      if ((rest.match(INLINE_BULLET)?.length ?? 0) >= (lead ? 1 : 2)) return lead + rest.replace(INLINE_BULLET, '\n• ');
      // numbers that count up from the line's own number, or from 1, are the next items; "27.10" or "version 2." are not
      const nums = [...rest.matchAll(INLINE_NUMBER)].map((m) => Number(m[1]));
      const next = Number(lead.match(/\d+/)?.[0] ?? 0) + 1;
      if (nums.length >= 2 && nums.every((n, k) => n === next + k)) return lead + rest.replace(INLINE_NUMBER, '\n$1. ');
      return line;
    })
    .replace(/^[ \t]*\|.*\|[ \t]*\n[ \t]*\|?[ \t]*:?-{3,}.*\n((?:[ \t]*\|.*\|[ \t]*(?:\n|$))*)/gm, (table) => {
      const [head, , ...rows] = table.replace(/\n$/, '').split('\n');
      return [`**${cells(head).join(' · ')}**`, ...rows.map((r) => `• ${cells(r).join(' — ')}`)].join('\n') + (table.endsWith('\n') ? '\n' : '');
    })).join('');
}

/** The subset of Markdown models actually write -> Telegram HTML. */
export function mdToHtml(md: string): string {
  const stash: string[] = [];
  const keep = (html: string) => `\u0000${stash.push(html) - 1}\u0000`;
  let s = tidyLists(md).replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code) => keep(`<pre>${esc(code.replace(/\n$/, ''))}</pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_m, code) => keep(`<code>${esc(code)}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, t, u) => keep(`<a href="${esc(u).replace(/"/g, '&quot;')}">${esc(t)}</a>`));
  s = esc(s);
  s = s.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,!?:;]|$)/gm, '$1<i>$2</i>');
  s = s.replace(/^(\s*)[-*]\s+/gm, '$1• ');
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i) => stash[Number(i)]);
}

export function chunks(text: string, max = 3800): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) out.push(rest);
  return out;
}

// ------------------------------------------------------------------- sending
export interface SendOpts {
  keyboard?: InlineKeyboard; replyTo?: number; plain?: boolean;
  /** say it as well: the text goes out as a voice message (with the text as its caption when it fits) */
  voice?: boolean;
  /** language of the voice ("pt-PT", "uk", an Azure voice name); unset: guessed from the text */
  voiceLang?: string | null;
  /** the chat to send to; the owner's own chat unless said otherwise */
  chat?: number;
}
export interface EditOpts { keyboard?: InlineKeyboard; chat?: number }

/** Send text (markdown in, split if long) to the owner, or to `opts.chat`. Returns the last message id. */
export async function send(botId: number, text: string, opts: SendOpts = {}): Promise<number> {
  const chat = opts.chat ?? config.ownerId;
  if (opts.voice && speechReady()) {
    const said = await sendSpoken(botId, text, opts).catch((e) => { console.error('[tg] spoken reply failed, sending text', e.message); return 0; });
    if (said) return said;
  }
  const parts = chunks(text || '…');
  let lastId = 0;
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    const extra = {
      link_preview_options: { is_disabled: true },
      ...(last && opts.keyboard ? { reply_markup: opts.keyboard } : {}),
      ...(i === 0 && opts.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
    };
    try {
      if (opts.plain) throw new Error('plain');
      lastId = (await api(botId).sendMessage(chat, mdToHtml(parts[i]), { parse_mode: 'HTML', ...extra })).message_id;
    } catch {
      // unbalanced markup: the text matters more than the formatting
      lastId = (await api(botId).sendMessage(chat, parts[i], extra)).message_id;
    }
    messages.put(botId, chat, lastId, 'bot', parts[i]);
    if (chat !== config.ownerId && chats.get(botId, chat)?.kind === 'group') groupLog.add(botId, chat, `${bots.get(botId)?.name ?? 'bot'} (you)`, parts[i], lastId, true);
  }
  return lastId;
}

export async function edit(botId: number, msgId: number, text: string, opts: EditOpts = {}): Promise<void> {
  const chat = opts.chat ?? config.ownerId;
  const extra = { link_preview_options: { is_disabled: true }, ...(opts.keyboard ? { reply_markup: opts.keyboard } : {}) };
  const body = text.length > 3900 ? text.slice(0, 3900) + '…' : text;
  messages.put(botId, chat, msgId, 'bot', body);
  try {
    await api(botId).editMessageText(chat, msgId, mdToHtml(body), { parse_mode: 'HTML', ...extra });
  } catch (e: any) {
    if (/not modified/i.test(e.message)) return;
    await api(botId).editMessageText(chat, msgId, body, extra).catch(() => {});
  }
}

/** Replace or remove the buttons under a message, leaving its text alone. */
export async function editMarkup(botId: number, msgId: number, keyboard?: InlineKeyboard, chat = config.ownerId): Promise<void> {
  await api(botId).editMessageReplyMarkup(chat, msgId, { reply_markup: keyboard })
    .catch((e: any) => { if (!/not modified/i.test(e.message)) throw e; });
}

/** Delete one of the bot's own messages (only possible for 48 hours; older ones are left alone). */
export const remove = (botId: number, msgId: number, chat = config.ownerId) => api(botId).deleteMessage(chat, msgId).then(() => true, () => false);

export const typing = (botId: number, chat = config.ownerId) => api(botId).sendChatAction(chat, 'typing').catch(() => {});
/** A reaction on a person's message: an acknowledgement that is not a message. */
export const react = (botId: number, msgId: number, emoji: '👍' | '👌', chat = config.ownerId) =>
  api(botId).setMessageReaction(chat, msgId, [{ type: 'emoji', emoji }]).catch(() => {});
/** A reaction with any emoji; Telegram allows a fixed set and refuses the rest, which is reported. */
export const reactWith = (botId: number, chat: number, msgId: number, emoji: string) =>
  api(botId).setMessageReaction(chat, msgId, [{ type: 'emoji', emoji: emoji.replace(/\uFE0F/g, '') as any }]);
export const leaveGroup = (botId: number, chat: number) => api(botId).leaveChat(chat).then(() => true, () => false);

// Messages that arrive together (the photos of an album, a few lines typed in
// a row) become one turn of the chat session, not one turn each. Telegram
// delivers an album as separate updates, so the only signal is time.
const BATCH_MS = 1500;
const batches = new Map<string, { parts: string[]; msgId: number; quiet: boolean; timer: NodeJS.Timeout }>();
/**
 * quiet: the message may not be for the bot; a 👍-only answer then means "not mine" and nothing is sent or reacted.
 * Also used by channel.ts for what arrives through a bridge: a turn is a turn wherever the message came from.
 */
export function batch(row: BotRow, chatId: number, part: string, msgId: number, quiet = false, delayMs = BATCH_MS): void {
  const key = `${row.id}:${chatId}`;
  const b = batches.get(key) ?? { parts: [], msgId, quiet, timer: undefined as unknown as NodeJS.Timeout };
  clearTimeout(b.timer);
  b.parts.push(part);
  b.msgId = msgId;
  b.quiet = b.quiet && quiet;
  b.timer = setTimeout(() => {
    batches.delete(key);
    agent.dropChoices(row.id, chatId);
    agent.enqueueFront(row.id, b.parts.join('\n'), b.msgId, chatId, b.quiet);
  }, delayMs);
  batches.set(key, b);
}

// Telegram shows a caption of up to 1024 characters under a voice message;
// a longer text is sent as a separate message after the voice.
const CAPTION_MAX = 1000;
/** Speak the text and send it as a voice message. Returns 0 when there is nothing to say aloud. */
async function sendSpoken(botId: number, text: string, opts: SendOpts): Promise<number> {
  const a = api(botId);
  const chat = opts.chat ?? config.ownerId;
  a.sendChatAction(chat, 'record_voice').catch(() => {});
  const audio = await speak(text, opts.voiceLang ?? null);
  if (!audio) return 0;
  const fits = text.length <= CAPTION_MAX;
  const extra = {
    ...(fits && opts.keyboard ? { reply_markup: opts.keyboard } : {}),
    ...(opts.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
  };
  const file = () => new InputFile(audio, 'reply.ogg');
  let id: number;
  try {
    if (!fits) throw new Error('long');
    id = (await a.sendVoice(chat, file(), { caption: mdToHtml(text), parse_mode: 'HTML', ...extra })).message_id;
  } catch {
    id = (await a.sendVoice(chat, file(), fits ? { caption: text, ...extra } : extra)).message_id;
  }
  if (!fits) id = await send(botId, text, { ...opts, voice: false, replyTo: undefined });
  else messages.put(botId, chat, id, 'bot', text);
  return id;
}

export async function sendDocument(botId: number, data: Buffer, filename: string, caption?: string, chat = config.ownerId): Promise<void> {
  await api(botId).sendDocument(chat, new InputFile(data, filename), caption ? { caption: caption.slice(0, 1000) } : {});
}

// ------------------------------------------------------------------ receiving
async function download(bot: Bot, fileId: string): Promise<Buffer> {
  const f = await bot.api.getFile(fileId);
  const res = await fetch(`https://api.telegram.org/file/bot${bot.token}/${f.file_path}`);
  if (!res.ok) throw new Error(`telegram file download: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function transcribe(audio: Buffer, filename: string): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)]), filename);
  form.append('model', 'whisper-large-v3-turbo');
  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST', headers: { authorization: `Bearer ${config.groqKey}` }, body: form,
  });
  if (!res.ok) throw new Error(`transcription failed: ${res.status}`);
  return ((await res.json()) as { text: string }).text.trim();
}

// The message id keeps the path unique: the photos of an album all arrive
// within the same second under the same name ("photo.jpg").
export async function saveToInbox(row: BotRow, msgId: number | string, data: Buffer, name: string): Promise<string> {
  const safe = name.replace(/[^\w.\-() ]+/g, '_').slice(-120) || 'file';
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const p = `/home/bot/inbox/${row.slug}/${stamp}-${msgId}-${safe}`;
  await box.putFile(p, data);
  return p;
}

/** What a message said, for quoting it back to the model: its text, or what kind of thing it was. */
function gist(m: any, max = 600): string {
  const text: string = neutralize(m.text ?? m.caption ?? '');
  const kind = m.photo ? 'a photo' : m.voice || m.audio ? 'a voice message' : m.video_note ? 'a video message'
    : m.document ? `the file ${m.document.file_name ?? ''}`.trim() : m.video ? 'a video' : m.sticker ? 'a sticker' : '';
  const t = text.length > max ? text.slice(0, max) + '…' : text;
  return kind ? (t ? `${kind}: "${t}"` : kind) : `"${t}"`;
}

/** A person as the model should see them: name and, when they have one, @username. */
export const personName = (u?: { first_name: string; last_name?: string }) => (u ? [u.first_name, u.last_name].filter(Boolean).join(' ') : 'someone');
const handle = (u?: { username?: string }) => (u?.username ? ` (@${u.username})` : '');
const isGroup = (t: string | undefined) => t === 'group' || t === 'supergroup';

/** Whether this person may give the bot work in this chat: the owner, a listed member, or anyone in a group the owner opened. */
export function mayAsk(botId: number, chatId: number, userId: number): boolean {
  if (isOwner(userId)) return true;
  if (chats.get(botId, userId)?.kind === 'member') return true;
  return !!chats.get(botId, chatId)?.open;
}

/** The message tags the bot, or replies to one of its messages. */
function addressesMe(m: Message, me: UserFromGetMe): boolean {
  if (m.reply_to_message?.from?.id === me.id) return true;
  const text = m.text ?? m.caption ?? '';
  for (const e of m.entities ?? m.caption_entities ?? []) {
    if (e.type === 'text_mention' && e.user.id === me.id) return true;
    if ((e.type === 'mention' || e.type === 'bot_command') && text.slice(e.offset, e.offset + e.length).toLowerCase().endsWith(`@${me.username.toLowerCase()}`)) return true;
  }
  return false;
}

// ------------------------------------------------------------------- knocking
// A stranger who opens a chat, or a group the bot finds itself in, is not
// answered: the owner is asked, once, whether the bot should work there.
/** `handle`: how to show the person besides the name (@username, an email), or ''; `where`: how their id is labelled, e.g. "Telegram id 123". Also used by channel.ts. */
export async function knockMember(row: BotRow, id: number, name: string, handle: string, where: string): Promise<void> {
  if (knocks.seen(row.id, id)) return;
  knocks.mark(row.id, id);
  const r = requests.create(row.id, null, 'knock', { kind: 'member', id, name, handle });
  const msgId = await send(row.id, `👤 **${name}**${handle ? ` (${handle})` : ''} (${where}) opened a chat with me. Should I work with them? They could give me tasks and ask me questions in their own chat. Approvals, secrets and my screen stay with you.`, {
    keyboard: new InlineKeyboard().text('✅ Yes, work with them', `tm:${r.id}:y`).text('🚫 No', `tm:${r.id}:n`),
  });
  requests.setMessage(r.id, msgId);
}

/** `note`: what the owner should know about hearing everything there (Telegram's privacy mode, a service's approval), or ''. Also used by channel.ts. */
export async function knockGroup(row: BotRow, chatId: number, title: string, by: string | null, note: string, where = 'group'): Promise<void> {
  if (knocks.seen(row.id, chatId)) return;
  knocks.mark(row.id, chatId);
  const r = requests.create(row.id, null, 'knock', { kind: 'group', id: chatId, title, by });
  const msgId = await send(row.id, `👥 I am in the ${where} **${title}**${by ? `, added by ${by}` : ''}. Should I listen there? I would keep what is discussed in my memory and answer when I am tagged.${note ? `\n\n_${note}_` : ''}`, {
    keyboard: new InlineKeyboard().text('✅ Listen; the team may ask me', `tm:${r.id}:y`).row()
      .text('✅ Listen; anyone there may ask me', `tm:${r.id}:o`).row()
      .text('🚪 Leave the group', `tm:${r.id}:l`),
  });
  requests.setMessage(r.id, msgId);
}

const privacyNote = (me: UserFromGetMe) => me.can_read_all_group_messages ? '' :
  'Right now Telegram shows me only messages that tag me. To let me hear everything there: in @BotFather send /setprivacy, choose me, then Disable, and add me to the group again.';

/** The main bot's username and whether Telegram lets it create bots for its owner ("Bot Management Mode"). */
export async function manager(): Promise<{ username: string; canManage: boolean }> {
  const me: any = await (await fetch(`https://api.telegram.org/bot${config.mainBotToken}/getMe`)).json();
  return { username: me.result?.username ?? '', canManage: !!me.result?.can_manage_bots };
}

export function wire(row: BotRow, bot: Bot) {
  instances.set(row.id, bot);
  // The owner created a bot through the one-tap link: Telegram reports it to
  // the managing (main) bot. Newer than the library's types, hence the cast;
  // it runs before the filter below, which cannot read this update type.
  bot.use(async (ctx, next) => {
    const u = ctx.update as any;
    const created = u.managed_bot?.bot ?? u.message?.managed_bot_created?.bot;
    if (!created) return next();
    // only the owner's own creations, and only on the managing bot
    const by = u.managed_bot?.user?.id ?? u.message?.from?.id;
    if (by === config.ownerId && !row.token_enc && !seenManaged.has(created.id)) {
      seenManaged.add(created.id);
      await botManaged(created);
    }
  });

  // Added to a group, or removed from one. Whether to listen there is the owner's call.
  bot.on('my_chat_member', async (ctx) => {
    const u = ctx.myChatMember;
    if (!isGroup(u.chat.type)) return;
    const status = u.new_chat_member.status;
    const title = ('title' in u.chat && u.chat.title) || String(u.chat.id);
    if (status === 'member' || status === 'administrator') {
      if (chats.get(row.id, u.chat.id)) return;   // re-added to a group it already listens in
      await knockGroup(row, u.chat.id, title, u.from.id === config.ownerId ? 'you' : `${personName(u.from)}${handle(u.from)}`, privacyNote(ctx.me));
    } else if (status === 'left' || status === 'kicked') {
      knocks.forget(row.id, u.chat.id);
      if (chats.remove(row.id, u.chat.id)) {
        events.add(row.id, `You were removed from the group "${title}" and no longer listen there.`);
        agent.enqueueFront(row.id, null);
      }
    }
  });

  // Who gets through: the owner in their own chat, allowed team members in
  // theirs, and groups the owner chose. Everyone else is ignored without a
  // reply (the bot's username is discoverable; its existence should not be
  // confirmed to strangers), and the owner is asked once about each newcomer.
  bot.use(async (ctx, next) => {
    const from = ctx.from, chat = ctx.chat;
    if (!from || !chat) return;
    if (chat.type === 'private') {
      if (from.id === config.ownerId || chats.get(row.id, chat.id)?.kind === 'member') return next();
      if (ctx.message) await knockMember(row, from.id, personName(from), from.username ? `@${from.username}` : '', `Telegram id ${from.id}`);
      return;
    }
    if (chat.type !== 'group' && chat.type !== 'supergroup') return;
    if (chats.get(row.id, chat.id)) return next();
    if (ctx.message) await knockGroup(row, chat.id, chat.title || String(chat.id), null, privacyNote(ctx.me));
  });

  // Commands work in private chats. Members get the few that are about their
  // own conversation; everything else is the owner's.
  const dm = bot.chatType('private');
  const ownerOnly = (handler: (ctx: Context) => unknown) => (ctx: Context) =>
    ctx.from?.id === config.ownerId ? handler(ctx) : ctx.reply('Only the owner can do that.');
  dm.command('start', (ctx) => ctx.reply(`${bots.get(row.id)?.name ?? row.name} is online. Tell me what to do.\n/help lists the commands.`));
  // the main bot is also the way to the others
  if (!row.token_enc) dm.command('bots', ownerOnly((ctx) => {
    const list = siblings(row.id).map((b) => `<a href="https://t.me/${b.username}">${esc(b.name)}</a>${b.about ? `\n${esc(b.about)}` : ''}`);
    return ctx.reply(list.join('\n\n') || 'No other bots yet. Ask me to create one.', { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
  }));
  dm.command('help', (ctx) => ctx.reply((ctx.from?.id === config.ownerId ? [
    ...(row.token_enc ? [] : ['/bots - my other bots']),
    '/tasks - what is running',
    '/cancel <id> - stop a task',
    '/schedules - recurring and planned tasks',
    '/screen - a link to watch and control my screen',
    '/secrets - names of stored secrets',
    '/forget <NAME> - delete a stored secret',
    '/voice - spoken replies on or off',
    '/status - live "Working" messages for tasks on or off',
    '/team - who I work with besides you',
    '/allow <id> [name] - let a person talk to me',
    '/revoke <id> - take that back (a person or a group)',
    '/trust <id> [off] - let their work use my mail and stored secrets',
    '/new - start a fresh conversation (memory file is kept)',
    '/channel - bridges to other chat services (Google Chat)',
    'A photo with the caption /avatar becomes my picture',
  ] : [
    '/new - start a fresh conversation with me',
    'Anything else: just tell me what you need.',
  ]).join('\n')));
  dm.command('status', ownerOnly((ctx) => {
    const on = !bots.get(row.id)?.status_msgs;
    bots.setStatusMsgs(row.id, on);
    events.add(row.id, `The owner turned live task status messages ${on ? 'on' : 'off'} with /status.`);
    return ctx.reply(on ? 'Live status messages are on: a task started from chat shows a "Working" message while it runs.' : 'Live status messages are off: tasks are silent until their result.');
  }));
  dm.command('voice', ownerOnly((ctx) => {
    if (!speechReady()) return ctx.reply('Spoken replies are not set up (no Groq key).');
    const on = !bots.get(row.id)?.voice;
    bots.setVoice(row.id, on);
    events.add(row.id, `The owner turned spoken replies ${on ? 'on' : 'off'} with /voice.`);
    return ctx.reply(!on ? 'Spoken replies are off.'
      : `Spoken replies are on: my messages come as voice messages${multilingual() ? '' : ', in English'}. /voice turns them off.`);
  }));
  dm.command('tasks', ownerOnly((ctx) => ctx.reply(agent.taskList(row.id) || 'No tasks yet.')));
  dm.command('schedules', ownerOnly((ctx) => ctx.reply(agent.scheduleList(row.id) || 'No schedules. Ask me in plain words to set one up.')));
  // Who the bot listens to is granted and revoked by the owner only. These two
  // commands do it without the model, so they work whatever the chat session does.
  dm.command('team', ownerOnly((ctx) => ctx.reply(agent.teamList(row.id))));
  dm.command('allow', ownerOnly(async (ctx) => {
    const [id, ...name] = String(ctx.match).trim().split(/\s+/);
    if (!/^\d+$/.test(id ?? '')) return ctx.reply('Usage: /allow <Telegram user id> [name]\nThe id is in my message when someone opens a chat with me, or in a [system] note when you forward me their message.');
    await ctx.reply(await agent.allowMember(row.id, Number(id), name.join(' ')));
  }));
  dm.command('revoke', ownerOnly(async (ctx) => {
    const [id, leave] = String(ctx.match).trim().split(/\s+/);
    if (!/^-?\d+$/.test(id ?? '')) return ctx.reply(`Usage: /revoke <id> [leave]\n${agent.teamList(row.id)}`);
    await ctx.reply(await agent.revoke(row.id, Number(id), leave === 'leave'));
  }));
  // Whether work asked for in a team chat may use the bot's mailboxes and stored secrets: the owner's switch, without the model.
  dm.command('trust', ownerOnly(async (ctx) => {
    const [id, off] = String(ctx.match).trim().split(/\s+/);
    if (!/^-?\d+$/.test(id ?? '')) return ctx.reply(`Usage: /trust <id> [off]\nLets work asked for by that person or group use my mailboxes and the stored secrets; "off" takes it back.\n${agent.teamList(row.id)}`);
    await ctx.reply(agent.trust(row.id, Number(id), off !== 'off'));
  }));
  dm.command('cancel', ownerOnly(async (ctx) => {
    const id = Number(ctx.match);
    const t = id ? tasks.get(id) : undefined;
    if (!t || t.bot_id !== row.id) return ctx.reply('Usage: /cancel <task id>');
    await ctx.reply(await agent.cancelTask(t.id));
  }));
  dm.command('screen', ownerOnly(async (ctx) => {
    const url = await agent.screenLink(row.id);
    await ctx.reply('Live screen. The button works for 24 hours.', {
      reply_markup: new InlineKeyboard().webApp('🖥 Open screen', url),
    });
  }));
  dm.command('secrets', ownerOnly((ctx) => {
    const list = secrets.names();
    return ctx.reply(list.length ? list.map((s) => `${s.name} - ${s.description}`).join('\n') : 'No secrets stored.');
  }));
  dm.command('forget', ownerOnly((ctx) => ctx.reply(secrets.delete(String(ctx.match).trim()) ? 'Deleted.' : 'No secret with that name.')));
  dm.command('new', (ctx) => { chats.setSession(row.id, ctx.chat.id, null); return ctx.reply('Started a fresh conversation.'); });
  // Bridges to other chat services (channel.ts): the owner makes a token here and gives it to the bridge.
  dm.command('channel', ownerOnly(async (ctx) => {
    const [verb, name] = String(ctx.match).trim().toLowerCase().split(/\s+/);
    if (verb === 'add' && name) {
      if (!/^[a-z][a-z0-9]{1,15}$/.test(name)) return ctx.reply('Usage: /channel add <service>, e.g. /channel add gchat');
      const token = channels.create(row.id, name);
      return ctx.reply(`Token for the ${name} bridge of ${bots.get(row.id)?.name ?? row.name}, shown once:\n<code>${esc(token)}</code>\n\nPut it in the bridge's environment as CHANNEL_TOKEN. /channel add ${name} again makes a new one and the old stops working.`, { parse_mode: 'HTML' });
    }
    if (verb === 'remove' && name) return ctx.reply(channels.remove(row.id, name) ? `The ${name} bridge is disconnected; its token no longer works.` : `No ${name} bridge.`);
    const list = channels.forBot(row.id).map((c) => `${c.channel}: ${c.seen_at ? `last seen ${new Date(c.seen_at).toLocaleString('en-GB', { timeZone: config.timezone })}` : 'never connected'}${c.me ? ` as ${JSON.parse(c.me).name}` : ''}`);
    return ctx.reply(`${list.join('\n') || 'No bridges to other chat services.'}\n\n/channel add <service> makes a token for a bridge; /channel remove <service> disconnects it.`);
  }));

  bot.on('callback_query:data', async (ctx) => {
    const [kind, id, arg] = ctx.callbackQuery.data.split(':');
    // Approvals, help and who-may-talk-to-me are the owner's buttons, whoever manages to tap them.
    if (['ap', 'hd', 'hc', 'tm'].includes(kind) && ctx.from.id !== config.ownerId) {
      await ctx.answerCallbackQuery({ text: 'Only the owner can do that.' }).catch(() => {});
      return;
    }
    // Buttons in a group answer a question the bot asked there: for those who may ask it things.
    if (ctx.chat && isGroup(ctx.chat.type) && !mayAsk(row.id, ctx.chat.id, ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: 'Only the team can answer this.' }).catch(() => {});
      return;
    }
    const text = await agent.handleButton(kind, id, arg);
    await ctx.answerCallbackQuery({ text }).catch(() => {});
  });

  bot.on('message', async (ctx: Context) => {
    try {
      if (ctx.chat!.type === 'private') await privateMessage(row, bot, ctx);
      else await groupMessage(row, bot, ctx);
    } catch (e: any) {
      console.error(`[tg:${row.slug}]`, e);
      await ctx.reply(`Could not process that message: ${e.message}`).catch(() => {});
    }
  });

  // A reaction on a message is the person's answer to it, without a message of
  // their own. Telegram sends only the message id; the text is kept in the db.
  // In a group (where Telegram reports reactions only to an admin bot) one
  // counts only on the bot's own message, from the owner or a listed member:
  // the rest is the group's talk among itself.
  bot.on('message_reaction', (ctx) => {
    const r = ctx.messageReaction!;
    const added = r.new_reaction.filter((n) => !r.old_reaction.some((o) => JSON.stringify(o) === JSON.stringify(n)));
    if (!added.length) return;                       // a reaction was removed: nothing to act on
    const known = messages.get(row.id, r.chat.id, r.message_id);
    if (r.chat.type !== 'private') {
      const member = r.user && (r.user.id === config.ownerId || chats.get(row.id, r.user.id)?.kind === 'member');
      if (!member || known?.who !== 'bot') return;
    }
    const who = r.user?.id === config.ownerId ? 'The owner' : `${personName(r.user)}${handle(r.user)}`;
    const emoji = added.map((x) => x.type === 'emoji' ? x.emoji : x.type === 'paid' ? '⭐' : 'a custom emoji').join(' ');
    const target = !known ? 'an earlier message' : known.who === 'human' ? `their own message "${known.text}"` : `your message "${known.text}"`;
    const pending = requests.byMessage(row.id, r.chat.id, r.message_id);
    let note = '';
    if (pending?.kind === 'choice') {
      // the reaction stands in for a tap: the buttons are stale now
      note = ` The buttons under it were: ${(JSON.parse(pending.payload).options as string[]).join(' | ')}.`;
      agent.dropChoices(row.id, r.chat.id);
    } else if (pending) note = ' That message waits for a button tap or a reply, which a reaction does not replace.';
    events.add(row.id, `${who} reacted ${emoji} to ${target}.${note}`, r.chat.id);
    agent.enqueueFront(row.id, null, null, r.chat.id);
  });

  bot.catch((err) => console.error(`[tg:${row.slug}]`, err.error));
}

/** Voice, photos and files that came with a message: transcribed or saved, each as a line for the model. */
async function attachments(row: BotRow, bot: Bot, ctx: Context, who: string): Promise<{ text: string; notes: string[] } | null> {
  const m = ctx.message!;
  let text = m.text ?? m.caption ?? '';
  const notes: string[] = [];
  const voice = m.voice ?? m.audio ?? m.video_note;
  if (voice) {
    if (!config.groqKey) { await ctx.reply('Voice messages are not set up yet (no transcription key).'); return null; }
    const said = await transcribe(await download(bot, voice.file_id), 'voice.ogg');
    text = [text, said].filter(Boolean).join('\n');
    notes.push('(transcribed from a voice message)');
  }
  const doc = m.document ?? m.video ?? m.animation;
  const photo = m.photo?.at(-1);
  if (doc || photo) {
    const size = (doc ?? photo)!.file_size ?? 0;
    if (size > 20 * 1024 * 1024) { await ctx.reply('Telegram only lets bots download files up to 20 MB.'); return null; }
    const name = (doc && 'file_name' in doc && doc.file_name) || (photo ? 'photo.jpg' : 'file');
    const saved = await saveToInbox(row, m.message_id, await download(bot, (doc ?? photo)!.file_id), path.basename(name));
    notes.push(`[system] ${who} sent a file, saved at ${saved}`);
  }
  // Forwarded from a person: the id is what the owner needs to let that person talk to the bot.
  const fo = m.forward_origin as any;
  if (fo?.type === 'user') notes.push(`[system] This message was forwarded from ${personName(fo.sender_user)}${handle(fo.sender_user)}, Telegram id ${fo.sender_user.id}.`);
  else if (fo?.type === 'hidden_user') notes.push(`[system] This message was forwarded from "${neutralize(fo.sender_user_name)}", who hides their account.`);
  return { text, notes };
}

/** The owner's own chat, or an allowed member's: every message is a turn of that chat's session. */
async function privateMessage(row: BotRow, bot: Bot, ctx: Context): Promise<void> {
  const m = ctx.message!;
  const chatId = m.chat.id;
  const owner = chatId === config.ownerId;
  const who = owner ? 'The owner' : personName(m.from);
  // A photo captioned /avatar from the owner becomes the bot's picture, here and on every bridged service.
  if (owner && m.photo && /^\/avatar\b/i.test(m.caption ?? '')) {
    const err = await setPhoto(row, await download(bot, m.photo.at(-1)!.file_id));
    await ctx.reply(err ? `Could not set the picture: ${err}` : 'That is my picture now.');
    return;
  }
  const got = await attachments(row, bot, ctx, who);
  if (!got) return;
  // What a team member types is theirs to say, not a control-service line.
  const text = owner ? got.text : neutralize(got.text);
  if (!text && !got.notes.length) return;
  if (text) messages.put(row.id, chatId, m.message_id, 'human', text);

  // A reply to a task's question goes straight to that task.
  const replied = m.reply_to_message && requests.byMessage(row.id, chatId, m.reply_to_message.message_id);
  if (replied && replied.kind === 'question' && text) {
    agent.resolveRequest(replied.id, text);
    await ctx.react('👌').catch(() => {});
    return;
  }
  // Any other reply: the model is shown what the person is referring to.
  const quoted = m.reply_to_message as any;
  const context = quoted
    ? `[system] ${who} replies to ${quoted.from?.id === m.from?.id ? 'their own earlier message' : 'your message'}${
      m.quote ? `, quoting this part of it: "${neutralize(m.quote.text)}"` : `: ${gist(quoted)}`}`
    : '';
  batch(row, chatId, [context, text, ...got.notes].filter(Boolean).join('\n'), m.message_id);
}

/** A line of the group log, as the model will read it. */
const logLine = (m: Message): string => {
  const kind = m.photo ? '[photo]' : m.voice || m.audio ? '[voice message]' : m.video_note ? '[video message]'
    : m.document ? `[file ${m.document.file_name ?? ''}]` : m.video ? '[video]' : m.sticker ? `[sticker ${m.sticker.emoji ?? ''}]` : m.poll ? `[poll: ${m.poll.question}]`
    : m.new_chat_members ? `[joined: ${m.new_chat_members.map(personName).join(', ')}]` : m.left_chat_member ? `[left: ${personName(m.left_chat_member)}]` : '';
  const text = m.text ?? m.caption ?? '';
  const reply = m.reply_to_message ? `(replying to ${personName(m.reply_to_message.from)}: ${gist(m.reply_to_message, 80)}) ` : '';
  return `${reply}${[kind, text].filter(Boolean).join(' ')}`.trim();
};

/**
 * A listened group: everything said is logged for the memory. A message that
 * addresses the bot, from someone who may, becomes a turn of the group's
 * session, which then also reads what was said since its last turn.
 */
async function groupMessage(row: BotRow, bot: Bot, ctx: Context): Promise<void> {
  const m = ctx.message!;
  const chatId = m.chat.id;
  const from = m.from;
  if (!from || from.id === ctx.me.id) return;
  if ('title' in m.chat && m.chat.title && m.chat.title !== chats.get(row.id, chatId)?.title) chats.setTitle(row.id, chatId, m.chat.title);
  const name = `${personName(from)}${handle(from)}`;
  const line = logLine(m);
  if (line) groupLog.add(row.id, chatId, name, line, m.message_id);
  if (!mayAsk(row.id, chatId, from.id)) return;
  // Not tagged and not a reply to the bot: a small model judges whether it is for the bot anyway.
  let verdict: 'yes' | 'maybe' | 'no' = 'yes', tagged = true;
  if (!addressesMe(m, ctx.me)) {
    tagged = false;
    const plain = m.text ?? m.caption ?? '';
    if (!plain.trim()) return;
    const g = chats.get(row.id, chatId)!;
    const recent = groupLog.recent(row.id, chatId, 13).filter((r) => r.msg_id !== m.message_id);
    verdict = await isAddressed(bots.get(row.id)!, g, recent, name, plain);
    if (verdict === 'no') return;
  }

  const got = await attachments(row, bot, ctx, name);
  if (!got) return;
  const text = neutralize(got.text);
  if (!text && !got.notes.length) return;
  if (text) messages.put(row.id, chatId, m.message_id, 'human', text);
  const replied = m.reply_to_message && requests.byMessage(row.id, chatId, m.reply_to_message.message_id);
  if (replied && replied.kind === 'question' && text) {
    agent.resolveRequest(replied.id, text);
    await ctx.react('👌').catch(() => {});
    return;
  }
  const quoted = m.reply_to_message;
  const context = quoted && quoted.from?.id !== ctx.me.id ? `[system] They reply to ${personName(quoted.from)}'s message (message id ${quoted.message_id}): ${gist(quoted)}`
    : quoted ? `[system] They reply to your message${m.quote ? `, quoting this part of it: "${neutralize(m.quote.text)}"` : `: ${gist(quoted)}`}` : '';
  const standing = from.id === config.ownerId ? 'the owner' : chats.get(row.id, from.id)?.kind === 'member' ? 'a team member' : 'not on your team list';
  const how = tagged ? 'wrote to you in the group'
    : verdict === 'yes' ? 'wrote in the group, without tagging you, but it looks meant for you'
    : 'wrote in the group, without tagging you; it may be meant for you or for someone else';
  const hint = tagged ? '' : verdict === 'yes'
    ? '[system] Act on it as if you were tagged. If it turns out not to be for you after all, end with 👍 alone: nothing is sent then.'
    : '[system] If it is clearly for you, act on it. If you are not sure, ask in one short line whether it is for you, nothing more. If it is clearly not for you, end with 👍 alone: nothing is sent then.';
  batch(row, chatId, [`${name} (${standing}) ${how} (chat_id ${chatId}, message id ${m.message_id}):`, text, context, ...got.notes, hint].filter(Boolean).join('\n'), m.message_id, !tagged);
}

export async function startBot(row: BotRow): Promise<void> {
  const bot = new Bot(bots.token(row));
  wire(row, bot);
  await bot.api.setMyCommands([
    ...(row.token_enc ? [] : [{ command: 'bots', description: 'My other bots' }]),
    { command: 'tasks', description: 'What is running' },
    { command: 'schedules', description: 'Recurring and planned tasks' },
    { command: 'screen', description: 'Watch my screen' },
    { command: 'cancel', description: 'Stop a task: /cancel <id>' },
    { command: 'voice', description: 'Spoken replies on/off' },
    { command: 'status', description: 'Live task status messages on/off' },
    { command: 'team', description: 'Who I work with' },
    { command: 'allow', description: 'Let a person talk to me: /allow <id> [name]' },
    { command: 'revoke', description: 'Take that back: /revoke <id>' },
    { command: 'trust', description: 'Let a team chat use my mail and secrets: /trust <id> [off]' },
    { command: 'new', description: 'Fresh conversation' },
    { command: 'channel', description: 'Bridges to other chat services' },
    { command: 'help', description: 'All commands' },
  ]).catch(() => {});
  await bot.api.setChatMenuButton({ menu_button: { type: 'web_app', text: 'Open', web_app: { url: appUrl(row) } } })
    .catch((e) => console.error(`[tg:${row.slug}] menu button`, e.message));
  // long polling; resolves only when the bot stops
  bot.start({
    allowed_updates: ['message', 'message_reaction', 'callback_query', 'my_chat_member', ...(row.token_enc ? [] : ['managed_bot'])] as any,
    onStart: (me) => {
      console.log(`[tg:${row.slug}] polling as @${me.username}`);
      if (!me.has_main_web_app && !(bots.get(row.id) as any)?.app_hinted) send(row.id, appHint(row, me.username)).catch(() => {});
    },
  }).catch((e) => console.error(`[tg:${row.slug}] stopped`, e));
}

export async function stopBot(botId: number): Promise<void> {
  await instances.get(botId)?.stop().catch(() => {});
  instances.delete(botId);
}

export async function stopAll(): Promise<void> {
  await Promise.all([...instances.values()].map((b) => b.stop().catch(() => {})));
}
