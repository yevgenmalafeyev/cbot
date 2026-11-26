// Google's events, of both kinds, turned into the few core understands:
// message, reaction, button, added, removed (core/src/channel.ts). The
// interaction events a Chat app gets by itself (a DM, a mention, a tap, being
// added or removed) and the space subscription's events (everything said in
// a listened space) overlap on mentions, so messages are deduplicated by name.
import { config } from './config.js';
import { core } from './core.js';
import { chat, ApiError, Attachment, Message, Space, TooLarge, User } from './google.js';
import { state, save } from './state.js';

const log = (...a: unknown[]) => console.log('[events]', ...a);

interface Who { ext: string; name?: string; email?: string }
interface Conv { kind: 'person' | 'group'; ext: string; title?: string }
export type CoreEvent =
  | { kind: 'message'; conv: Conv; from: Who; msg: { ext: string; thread?: string; threadReply?: boolean }; text?: string; mentionsMe?: boolean; attachments?: { name?: string; path?: string; text?: string; url?: string }[]; quoted?: { ext?: string; text?: string }; edited?: boolean }
  | { kind: 'reaction'; conv: Conv; from: Who; msg: { ext: string }; emoji: string }
  | { kind: 'button'; conv: Conv; from: Who; msg?: { ext: string }; data: string }
  | { kind: 'added'; conv: Conv; by?: Who }
  | { kind: 'removed'; conv: Conv };

// ------------------------------------------------------------------ helpers
const whoOf = (u?: User): Who | undefined => u?.name ? { ext: u.name, name: u.displayName, email: u.email } : undefined;
const isDm = (s: Space) => s.spaceType === 'DIRECT_MESSAGE' || s.type === 'DM';
const spaceOf = (name: string) => name.split('/').slice(0, 2).join('/');

// ------------------------------------------------------------- confirmation
// An event is a claim: whoever can publish to the topic can write one. The
// Chat API, asked with the app's own key, says what is true: whether the
// message exists, who wrote it, what it says, and what kind of space it is in.
// Only a person's display name and email come with the event alone (Google
// does not give them to an app otherwise); an email stays with the first
// account seen with it.
/** Names as Google writes them: they go into API paths, so nothing else passes. */
const SPACE = /^spaces\/[A-Za-z0-9_-]{1,100}$/;
const MESSAGE = /^spaces\/[A-Za-z0-9_-]{1,100}\/messages\/[A-Za-z0-9_.-]{1,200}$/;
const refused = (e: unknown) => e instanceof ApiError && [400, 403, 404].includes(e.status);

/** The message as Google has it; undefined when Google does not show it to this app (forged, or gone). Any other failure is thrown, to be tried again. */
async function confirmed(name: string): Promise<Message | undefined> {
  if (!MESSAGE.test(name)) { log('dropped: not a message name'); return undefined; }
  try { return await chat.getMessage(name); }
  catch (e) {
    if (!refused(e)) throw e;
    log(`dropped: Google does not show ${name} to this app`);
    return undefined;
  }
}

const spaces = new Map<string, { space: Space; at: number }>();
/** The space as Google has it (kept for ten minutes); undefined when the app is not in it. */
async function confirmedSpace(name: string): Promise<Space | undefined> {
  if (!SPACE.test(name)) { log('dropped: not a space name'); return undefined; }
  const had = spaces.get(name);
  if (had && Date.now() - had.at < 600_000) return had.space;
  try {
    const space = await chat.getSpace(name);
    spaces.set(name, { space: { ...space, name }, at: Date.now() });
    if (spaces.size > 1000) spaces.delete(spaces.keys().next().value!);
    return { ...space, name };
  } catch (e) {
    if (!refused(e)) throw e;
    log(`dropped: this app is not in ${name}`);
    return undefined;
  }
}

/** False when the event names an email that another account was seen with before. */
function sameAccount(w?: Who): boolean {
  const email = w?.email?.toLowerCase();
  if (!w || !email) return true;
  const had = state.emails[email];
  if (!had) { state.emails[email] = w.ext; save(); return true; }
  if (had !== w.ext) log(`dropped: ${email} came with ${w.ext}, but belongs to ${had} (if the account was replaced, delete the email from state.json)`);
  return had === w.ext;
}

const titles = new Map<string, string>();
/** A space as core sees it. A DM is the person's conversation; a space is a group with a title. `sender`: who wrote there, when that is confirmed. */
async function convOf(space: Space, sender?: User): Promise<Conv> {
  if (isDm(space)) {
    if (sender?.name && state.dms[sender.name] !== space.name) { state.dms[sender.name] = space.name; save(); }
    return { kind: 'person', ext: space.name };
  }
  let title = space.displayName || titles.get(space.name);
  if (!title) {
    title = await chat.getSpace(space.name).then((s) => s.displayName || '', () => '');
    if (title) titles.set(space.name, title);
  }
  return { kind: 'group', ext: space.name, title };
}

// A mention arrives twice (interaction event and subscription); the newest few thousand names are remembered.
const seen = new Map<string, true>();
function duplicate(name: string): boolean {
  if (seen.has(name)) return true;
  seen.set(name, true);
  if (seen.size > 5000) seen.delete(seen.keys().next().value!);
  return false;
}

/** Files that came with a message: uploaded ones go to the bot's inbox through core (voice messages get transcribed), Drive ones are named with a link. */
async function attachments(m: Message, conv: Conv, from: Who): Promise<NonNullable<Extract<CoreEvent, { kind: 'message' }>['attachments']>> {
  if (!m.attachment?.length) return [];
  // Nothing of a stranger's is fetched, stored or transcribed: core is asked first whether it will hear the message at all.
  if (!await core.admits(conv, from).catch((e) => { log(`asking core about ${from.ext}: ${e.message}`); return false; })) return m.attachment.map((a) => ({ name: `${a.contentName || 'file'} (not fetched)` }));
  const out: { name?: string; path?: string; text?: string; url?: string }[] = [];
  for (const a of m.attachment) out.push(await attachment(a));
  return out;
}
async function attachment(a: Attachment): Promise<{ name?: string; path?: string; text?: string; url?: string }> {
  const name = a.contentName || 'file';
  if (a.driveDataRef?.driveFileId) return { name, url: `https://drive.google.com/file/d/${a.driveDataRef.driveFileId}/view` };
  const ref = a.attachmentDataRef?.resourceName;
  if (!ref) return { name };
  try {
    const data = await chat.download(ref, config.fileLimit);
    const voice = /^audio\//.test(a.contentType ?? '');
    const r = await core.file(data, name, voice);
    if (r.error) { log(`file ${name}: ${r.error}`); return { name: `${name} (${r.error})` }; }
    return { name, ...r };
  } catch (e: any) {
    if (e instanceof TooLarge) return { name: `${name} (not fetched: over the limit of ${Math.round(config.fileLimit / 1048576)} MB)` };
    log(`attachment ${name}: ${e.message}`);
    return { name: `${name} (could not be fetched)` };
  }
}

function mentionsMe(m: Message): boolean {
  for (const a of m.annotations ?? []) {
    const u = a.userMention?.user;
    // this app, once it knows its own name (learnt from its first message); until then any app
    if (a.type === 'USER_MENTION' && u && (state.me ? u.name === state.me.ext : u.type === 'BOT')) return true;
  }
  return false;
}

async function messageEvent(m: Message, space: Space, edited = false): Promise<CoreEvent | null> {
  if (!m.name) return null;
  if (config.verify) {
    if (m.sender && (m.sender.type === 'BOT' || m.sender.name === state.me?.ext)) return null;   // nothing to ask Google about
    const real = await confirmed(m.name);
    const where = real && await confirmedSpace(spaceOf(m.name));
    if (!real || !where) return null;
    if (!real.sender?.name || (m.sender?.name && m.sender.name !== real.sender.name)) { log(`dropped: ${m.name} was not written by ${m.sender?.name}`); return null; }
    // Google's answer is the message; the event adds the sender's name and email, and what the answer may leave out
    m = { ...m, ...real, name: m.name, sender: { ...m.sender, name: real.sender.name, type: real.sender.type ?? m.sender?.type } };
    space = where;
  }
  if (!m.sender) return null;
  if (m.sender.type === 'BOT' || m.sender.name === state.me?.ext) return null;   // its own messages, and other apps'
  if (!sameAccount(whoOf(m.sender))) return null;
  if (!edited && duplicate(m.name)) return null;
  const conv = await convOf(space, m.sender);
  const from = whoOf(m.sender)!;
  const quotedName = m.quotedMessageMetadata?.name;
  const quoted = quotedName ? { ext: quotedName, text: (await chat.getMessage(quotedName).catch(() => undefined))?.text } : undefined;
  return {
    kind: 'message', conv, from,
    msg: { ext: m.name, thread: m.thread?.name, threadReply: !!m.threadReply },
    text: m.text ?? '', mentionsMe: conv.kind === 'group' && mentionsMe(m),
    attachments: edited ? [] : await attachments(m, conv, from), quoted, edited,
  };
}

// -------------------------------------------------------- interaction events
// What the Chat app gets by itself. Two shapes exist: the classic one and the
// add-on one (payloads under `chat`); both are read.
export async function fromInteraction(ev: any): Promise<CoreEvent[]> {
  const c = ev.chat ?? {};
  const type: string = ev.type ?? (c.messagePayload ? 'MESSAGE' : c.addedToSpacePayload ? 'ADDED_TO_SPACE' : c.removedFromSpacePayload ? 'REMOVED_FROM_SPACE' : c.buttonClickedPayload ? 'CARD_CLICKED' : '');
  const payload = c.messagePayload ?? c.addedToSpacePayload ?? c.removedFromSpacePayload ?? c.buttonClickedPayload ?? ev;
  let space: Space | undefined = payload.space ?? ev.space;
  const user: User | undefined = ev.user ?? c.user;
  if (!space?.name) return [];
  if (!sameAccount(whoOf(user))) return [];
  switch (type) {
    case 'MESSAGE': {
      const m: Message | undefined = payload.message ?? ev.message;
      const e = m && await messageEvent(m, space);
      return e ? [e] : [];
    }
    case 'ADDED_TO_SPACE':
      if (config.verify && !(space = await confirmedSpace(space.name))) return [];
      return isDm(space) ? [] : [{ kind: 'added', conv: await convOf(space), by: whoOf(user) }];
    case 'REMOVED_FROM_SPACE':
      spaces.delete(space.name);
      delete state.subscriptions[space.name]; save();
      return isDm(space) ? [] : [{ kind: 'removed', conv: await convOf(space) }];
    case 'CARD_CLICKED': {
      const params: { key: string; value: string }[] = ev.action?.parameters ?? [];
      const data = params.find((p) => p.key === 'data')?.value ?? ev.commonEventObject?.parameters?.data ?? '';
      const from = whoOf(user);
      if (!from || !/^[\w:.-]{1,64}$/.test(String(data))) return [];   // only what core's own buttons carry
      const m: Message | undefined = payload.message ?? ev.message;
      if (config.verify) {
        // the button must be on a message of this app's that Google knows; who tapped it is the event's word
        const real = m?.name ? await confirmed(m.name) : undefined;
        const where = real && await confirmedSpace(spaceOf(real.name));
        if (!real || !where) return [];
        if (state.me && real.sender?.name !== state.me.ext) { log(`dropped: a tap on ${real.name}, which is not this app's message`); return []; }
        return [{ kind: 'button', conv: await convOf(where), from, msg: { ext: real.name }, data }];
      }
      return [{ kind: 'button', conv: await convOf(space, user), from, msg: m?.name ? { ext: m.name } : undefined, data }];
    }
    default:
      return [];
  }
}

// ----------------------------------------------------------- space events
// What a subscription to a space delivers (CloudEvents): messages, edits, reactions.
export async function fromSubscription(type: string, subject: string, data: any): Promise<CoreEvent[]> {
  const spaceName = subject.replace(/^\/\/chat\.googleapis\.com\//, '') || spaceOf(data?.message?.name ?? '');
  let space: Space = { name: spaceName };
  const out: CoreEvent[] = [];
  if (config.verify) {
    const where = spaceName ? await confirmedSpace(spaceName) : undefined;
    if (!where) return [];
    space = where;
  }
  if (/\.message\.v1\.(created|batchCreated|updated|batchUpdated)$/.test(type)) {
    const edited = /pdated$/.test(type);
    for (const m of (data.messages ?? [data.message]).filter(Boolean) as Message[]) {
      const full = config.verify || m.text !== undefined || m.attachment ? m : await chat.getMessage(m.name).catch(() => m);
      const e = await messageEvent(full, config.verify ? space : full.space ?? space, edited);
      if (e) out.push(e);
    }
  } else if (/\.reaction\.v1\.(created|batchCreated)$/.test(type)) {
    for (const r of (data.reactions ?? [data.reaction]).filter(Boolean) as { name: string; user?: User; emoji?: { unicode?: string } }[]) {
      const from = whoOf(r.user);
      if (!from || r.user?.type === 'BOT') continue;
      out.push({ kind: 'reaction', conv: await convOf(space, config.verify ? undefined : r.user), from, msg: { ext: r.name.replace(/\/reactions\/[^/]+$/, '') }, emoji: r.emoji?.unicode ?? 'a custom emoji' });
    }
  }
  return out;
}
