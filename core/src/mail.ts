// Mail for the bots: Gmail over its API, anything else over IMAP/SMTP.
//
// Everything runs here in core, because core holds the credentials. The agents
// get tools (search, read, send, ...) and never the tokens or passwords. That
// also lets core enforce the rule instead of trusting the agent with it:
// sending and trashing always go through the owner's Approve button.
//
// Accounts belong to a bot. The owner can connect any number of accounts to
// any bot at any time, from chat.
import path from 'node:path';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { ImapFlow } from 'imapflow';
import { simpleParser, ParsedMail } from 'mailparser';
import { htmlToText } from 'html-to-text';
import { config } from './config.js';
import { box } from './box.js';
import { db, encrypt, decrypt, events, links, now, BotRow, LinkRow, TaskRow } from './db.js';
import { createApproval, createTask, enqueueFront } from './agent.js';
import { RunContext } from './claude.js';
import { fence, oneLine } from './untrusted.js';
import * as tg from './channel.js';

db.exec(`
CREATE TABLE IF NOT EXISTS mail_accounts (
  id         INTEGER PRIMARY KEY,
  bot_id     INTEGER NOT NULL REFERENCES bots(id),
  kind       TEXT NOT NULL,          -- gmail | imap
  address    TEXT NOT NULL,
  creds_enc  BLOB NOT NULL,          -- JSON, encrypted
  created_at INTEGER NOT NULL,
  UNIQUE (bot_id, address)
);
CREATE TABLE IF NOT EXISTS mail_watches (
  id           INTEGER PRIMARY KEY,
  bot_id       INTEGER NOT NULL REFERENCES bots(id),
  account_id   INTEGER NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  query        TEXT NOT NULL,
  instructions TEXT NOT NULL,
  model        TEXT NOT NULL,
  needs_screen INTEGER NOT NULL DEFAULT 0,
  once         INTEGER NOT NULL DEFAULT 0,
  enabled      INTEGER NOT NULL DEFAULT 1,
  seen         TEXT,                 -- JSON array of recently matched message ids; NULL until first check
  last_error   TEXT,
  created_at   INTEGER NOT NULL
);
`);

interface AccountRow { id: number; bot_id: number; kind: 'gmail' | 'imap'; address: string; creds_enc: Buffer; created_at: number }
interface WatchRow {
  id: number; bot_id: number; account_id: number; title: string; query: string; instructions: string; model: string;
  needs_screen: number; once: number; enabled: number; seen: string | null; last_error: string | null;
}
interface GmailCreds { refresh_token: string }
interface ImapCreds { imap_host: string; imap_port: number; smtp_host: string; smtp_port: number; username: string; password: string }
interface Summary { id: string; from: string; subject: string; date: string; snippet?: string; unread: boolean }
interface OutMail { to: string; cc?: string; bcc?: string; subject: string; body: string; reply_to_id?: string; attachments?: string[] }

const accountsOf = (botId: number) => db.prepare('SELECT * FROM mail_accounts WHERE bot_id = ? ORDER BY id').all(botId) as AccountRow[];
function account(botId: number, address: string): AccountRow {
  const list = accountsOf(botId);
  const a = list.find((x) => x.address.toLowerCase() === String(address ?? '').toLowerCase()) ?? (list.length === 1 && !address ? list[0] : undefined);
  if (!a) throw new Error(list.length ? `No connected account "${address}". Connected: ${list.map((x) => x.address).join(', ')}` : 'No mail account is connected to this bot yet. The owner can connect one by asking the bot in chat.');
  return a;
}
const creds = <T>(a: AccountRow) => JSON.parse(decrypt(a.creds_enc)) as T;
function saveAccount(botId: number, kind: string, address: string, c: unknown) {
  db.prepare(`INSERT INTO mail_accounts (bot_id, kind, address, creds_enc, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(bot_id, address) DO UPDATE SET kind = excluded.kind, creds_enc = excluded.creds_enc`)
    .run(botId, kind, address, encrypt(JSON.stringify(c)), now());
}

// ======================================================================= Gmail
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const redirectUri = () => `${config.publicUrl}/oauth/google`;
export const gmailConfigured = () => !!(config.googleClientId && config.googleClientSecret);

/** Where the "connect Gmail" link sends the owner's browser. `state` is our one-time link token. */
export function gmailAuthUrl(state: string): string {
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: config.googleClientId, redirect_uri: redirectUri(), response_type: 'code', scope: SCOPE,
    access_type: 'offline', prompt: 'consent', state,
  });
}

async function googleToken(params: Record<string, string>): Promise<any> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: config.googleClientId, client_secret: config.googleClientSecret, ...params }),
  });
  const json: any = await res.json();
  if (!res.ok) throw new Error(`Google: ${json.error_description || json.error || res.status}`);
  return json;
}

/** Second half of the OAuth dance. Returns the connected address. */
export async function gmailCallback(link: LinkRow, code: string): Promise<string> {
  const tok = await googleToken({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() });
  if (!tok.refresh_token) throw new Error('Google returned no refresh token. Remove the app at myaccount.google.com/permissions and try again.');
  const profile: any = await (await fetch(`${GMAIL}/profile`, { headers: { authorization: `Bearer ${tok.access_token}` } })).json();
  if (!profile.emailAddress) throw new Error('Could not read the account address.');
  saveAccount(link.bot_id, 'gmail', profile.emailAddress, { refresh_token: tok.refresh_token } satisfies GmailCreds);
  links.use(link.token);
  events.add(link.bot_id, `The owner connected the Gmail account ${profile.emailAddress} to you.`);
  enqueueFront(link.bot_id, null);
  return profile.emailAddress;
}

const accessTokens = new Map<number, { token: string; exp: number }>();
async function gmail(a: AccountRow, pathAndQuery: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
  let t = accessTokens.get(a.id);
  if (!t || t.exp < now() + 60_000) {
    const tok = await googleToken({ refresh_token: creds<GmailCreds>(a).refresh_token, grant_type: 'refresh_token' });
    t = { token: tok.access_token, exp: now() + tok.expires_in * 1000 };
    accessTokens.set(a.id, t);
  }
  const res = await fetch(GMAIL + pathAndQuery, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${t.token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gmail: ${json.error?.message || res.status}`);
  return json;
}

async function gmailSearch(a: AccountRow, query: string, max: number): Promise<Summary[]> {
  const list = await gmail(a, `/messages?${new URLSearchParams({ q: query, maxResults: String(max) })}`);
  return Promise.all((list.messages ?? []).map(async (m: { id: string }) => {
    const d = await gmail(a, `/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`);
    const h = (n: string) => d.payload?.headers?.find((x: any) => x.name.toLowerCase() === n)?.value ?? '';
    return { id: m.id, from: h('from'), subject: h('subject'), date: h('date'), snippet: d.snippet, unread: (d.labelIds ?? []).includes('UNREAD') };
  }));
}

async function gmailRaw(a: AccountRow, id: string): Promise<{ raw: Buffer; threadId: string }> {
  const d = await gmail(a, `/messages/${encodeURIComponent(id)}?format=raw`);
  return { raw: Buffer.from(d.raw, 'base64url'), threadId: d.threadId };
}

// ======================================================================== IMAP
// Always encrypted: on a port without implicit TLS the upgrade is required, so
// a password is never sent in the clear.
const imapOptions = (c: ImapCreds) => ({
  host: c.imap_host, port: c.imap_port, auth: { user: c.username, pass: c.password }, logger: false as const,
  ...(c.imap_port === 993 ? { secure: true } : { secure: false, doSTARTTLS: true }),
});
/** A public mail server by name: not an address, not a bare host name such as the containers'. */
const mailHost = (h: unknown): string | undefined => {
  const s = String(h ?? '').trim().toLowerCase();
  return /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(s) && !/\.(local|internal|lan|localhost)$/.test(s) ? s : undefined;
};
const mailPort = (p: unknown, fallback: number): number | undefined => {
  const n = p === undefined || p === null ? fallback : Number(p);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
};
/** Runs fn with the folder opened (INBOX unless told otherwise); message ids are UIDs within that folder. */
async function withImap<T>(a: AccountRow, fn: (c: ImapFlow) => Promise<T>, folder = 'INBOX'): Promise<T> {
  const c = creds<ImapCreds>(a);
  const client = new ImapFlow(imapOptions(c));
  await client.connect();
  const lock = await client.getMailboxLock(folder || 'INBOX');
  try { return await fn(client); } finally { lock.release(); await client.logout().catch(() => {}); }
}
const folderOf = (f: unknown): string => { const s = String(f ?? '').trim(); if (s.length > 200 || /[\r\n\0]/.test(s)) throw new Error('Bad folder name.'); return s || 'INBOX'; };

/** The folders of an IMAP account, with unread counts. */
async function imapFolders(a: AccountRow): Promise<{ name: string; unread: number; specialUse?: string }[]> {
  return withImap(a, async (c) => {
    const out: { name: string; unread: number; specialUse?: string }[] = [];
    for (const m of await c.list()) {
      const st = await c.status(m.path, { unseen: true }).catch(() => null);
      out.push({ name: m.path, unread: (st && typeof st === 'object' && st.unseen) || 0, specialUse: m.specialUse });
    }
    return out;
  });
}

/** An IMAP folder by name (case-insensitive, "/" for nesting), created when missing. Returns its path. */
async function ensureImapFolder(c: ImapFlow, name: string, specialUse?: string): Promise<string> {
  const list = await c.list();
  if (specialUse) { const su = list.find((m) => m.specialUse === specialUse); if (su) return su.path; }
  const delim = list.find((m) => m.delimiter)?.delimiter || '/';
  const want = name.split('/').filter(Boolean).join(delim);
  const found = list.find((m) => m.path.toLowerCase() === want.toLowerCase() || m.name.toLowerCase() === want.toLowerCase());
  if (found) return found.path;
  await c.mailboxCreate(want);
  await c.mailboxSubscribe(want).catch(() => {});
  return want;
}

/** The useful subset of Gmail's search syntax, for IMAP servers. */
function imapCriteria(query: string): Record<string, unknown> {
  const crit: Record<string, unknown> = {};
  const words: string[] = [];
  for (const tok of query.match(/\S+:"[^"]*"|\S+/g) ?? []) {
    const m = tok.match(/^(\w+):"?([^"]*)"?$/);
    if (!m) { words.push(tok); continue; }
    const [, k, v] = m;
    if (k === 'from' || k === 'to' || k === 'subject') crit[k] = v;
    else if (k === 'is' && v === 'unread') crit.seen = false;
    else if (k === 'is' && v === 'read') crit.seen = true;
    else if (k === 'newer_than' && /^\d+d$/.test(v)) crit.since = new Date(now() - parseInt(v) * 86400_000);
    else if (k === 'after') crit.since = new Date(v.replace(/\//g, '-'));
    else if (k === 'before') crit.before = new Date(v.replace(/\//g, '-'));
    else words.push(tok);
  }
  if (words.length) crit.text = words.join(' ');
  return Object.keys(crit).length ? crit : { all: true };
}

async function imapSearch(a: AccountRow, query: string, max: number, folder = 'INBOX'): Promise<Summary[]> {
  return withImap(a, async (c) => {
    const uids = ((await c.search(imapCriteria(query), { uid: true })) || []).slice(-max);
    const out: Summary[] = [];
    if (!uids.length) return out;
    for await (const m of c.fetch(uids, { envelope: true, flags: true }, { uid: true })) {
      const f = m.envelope?.from?.[0];
      out.push({
        id: String(m.uid), from: f ? `${f.name ?? ''} <${f.address ?? ''}>`.trim() : '', subject: m.envelope?.subject ?? '',
        date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : '', unread: !m.flags?.has('\\Seen'),
      });
    }
    return out.reverse();
  }, folder);
}

// ================================================================== operations
const search = (a: AccountRow, q: string, max: number, folder = 'INBOX') => (a.kind === 'gmail' ? gmailSearch(a, q, max) : imapSearch(a, q, max, folder));

async function rawMessage(a: AccountRow, id: string, folder = 'INBOX'): Promise<{ raw: Buffer; threadId?: string }> {
  if (a.kind === 'gmail') return gmailRaw(a, id);
  return withImap(a, async (c) => {
    const m = await c.fetchOne(id, { source: true }, { uid: true });
    if (!m || !m.source) throw new Error(`No message with id ${id}.`);
    return { raw: m.source };
  }, folder);
}

const addr = (x: ParsedMail['from'] | ParsedMail['to']) => (Array.isArray(x) ? x.map((y) => y.text).join(', ') : x?.text ?? '');

const BODY_CUT = 30_000;

/**
 * The text of an HTML-only message. mailparser turns HTML into text only when
 * the HTML is the whole message, so an HTML part inside multipart/mixed or
 * multipart/alternative with no plain part (an iPhone forward, many
 * newsletters) would otherwise read as empty.
 */
const htmlBody = (html: string | false | undefined): string =>
  html ? htmlToText(html, { wordwrap: false, limits: { maxInputLength: 2_000_000 }, selectors: [{ selector: 'img', format: 'skip' }] }).trim() : '';

/**
 * One message for the agent. Everything the sender wrote (headers, body,
 * attachment names) goes inside one fence; our own notes stay outside it.
 * A very long body is cut and kept in full as a file.
 */
async function read(bot: BotRow, a: AccountRow, id: string, saveAttachments: boolean, folder = 'INBOX'): Promise<string> {
  const mail = await simpleParser((await rawMessage(a, id, folder)).raw);
  const lines = [
    `From: ${addr(mail.from)}`, `To: ${addr(mail.to)}`, ...(mail.cc ? [`Cc: ${addr(mail.cc)}`] : []),
    `Date: ${mail.date?.toISOString() ?? ''}`, `Subject: ${mail.subject ?? ''}`, '',
  ];
  const body = (mail.text ?? '').trim() || htmlBody(mail.html) || '(no text body)';
  const notes: string[] = [];
  if (body.length > BODY_CUT) {
    const p = `/home/bot/inbox/${bot.slug}/mail/${id}/body.txt`;
    await box.putFile(p, Buffer.from(body)).then(() => notes.push(`The body was cut at ${BODY_CUT} of ${body.length} characters; the full text is at ${p}.`), () => notes.push(`The body was cut at ${BODY_CUT} of ${body.length} characters.`));
  }
  lines.push(body.slice(0, BODY_CUT));
  if (mail.attachments.length) {
    lines.push('', 'Attachments:');
    for (const att of mail.attachments) {
      const name = (att.filename ?? 'attachment').replace(/[^\w.\-() ]+/g, '_');
      if (saveAttachments) {
        const p = `/home/bot/inbox/${bot.slug}/mail/${id}/${name}`;
        await box.putFile(p, att.content);
        lines.push(`- ${name} (${att.size} bytes) saved at ${p}`);
      } else {
        lines.push(`- ${name} (${att.size} bytes, ${att.contentType})`);
      }
    }
    if (!saveAttachments) notes.push('Call mail_read again with save_attachments=true to get the files.');
  }
  return [fence('mail message', lines.join('\n'), { account: a.address, id }), ...notes].join('\n');
}

/** The owner's own Gmail labels. System labels (INBOX, TRASH, SPAM ...) are left out: those have their own actions and approvals. */
async function gmailLabels(a: AccountRow): Promise<{ id: string; name: string }[]> {
  if (a.kind !== 'gmail') throw new Error('Labels are only available on Gmail accounts.');
  const list = await gmail(a, '/labels');
  return (list.labels ?? []).filter((l: any) => l.type === 'user').map((l: any) => ({ id: l.id, name: l.name }));
}

/** Add or remove one label, by name ("Clients/UPS" for a nested one). A label that does not exist yet is created when it is added. */
async function label(a: AccountRow, ids: string[], action: string, name: string): Promise<string> {
  if (!name || name.length > 200) throw new Error('Give the label name in "label".');
  const labels = await gmailLabels(a);
  let found = labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (!found && action === 'remove_label') throw new Error(`No label "${name}". Existing labels: ${labels.map((l) => l.name).join(', ') || 'none'}.`);
  const created = !found;
  found ??= await gmail(a, '/labels', { method: 'POST', body: { name } }) as { id: string; name: string };
  await gmail(a, '/messages/batchModify', { method: 'POST', body: { ids, ...(action === 'add_label' ? { addLabelIds: [found.id] } : { removeLabelIds: [found.id] }) } });
  return `Done: ${action} "${found.name}" on ${ids.length} message(s).${created ? ' The label did not exist and was created.' : ''}`;
}

async function modify(a: AccountRow, ids: string[], action: string, labelName = '', folder = 'INBOX'): Promise<string> {
  if (action === 'add_label' || action === 'remove_label') return label(a, ids, action, labelName.trim());
  if (a.kind === 'gmail') {
    if (action === 'move') {
      // filed under the label and out of the inbox
      const r = await label(a, ids, 'add_label', labelName.trim());
      await gmail(a, '/messages/batchModify', { method: 'POST', body: { ids, removeLabelIds: ['INBOX'] } });
      return r.replace('add_label', 'moved under');
    }
    const change: Record<string, { add?: string[]; remove?: string[] }> = {
      mark_read: { remove: ['UNREAD'] }, mark_unread: { add: ['UNREAD'] }, archive: { remove: ['INBOX'] },
      unarchive: { add: ['INBOX'] }, star: { add: ['STARRED'] }, unstar: { remove: ['STARRED'] }, spam: { add: ['SPAM'], remove: ['INBOX'] },
    };
    if (!change[action]) throw new Error(`Unknown action ${action}.`);
    await gmail(a, '/messages/batchModify', { method: 'POST', body: { ids, addLabelIds: change[action].add ?? [], removeLabelIds: change[action].remove ?? [] } });
    return `Done: ${action} on ${ids.length} message(s).`;
  }
  // IMAP: flags stay in place; filing is a move between folders (ids are UIDs in `folder`)
  const flag = { mark_read: ['\\Seen', true], mark_unread: ['\\Seen', false], star: ['\\Flagged', true], unstar: ['\\Flagged', false] }[action] as [string, boolean] | undefined;
  if (flag) {
    await withImap(a, (c) => (flag[1] ? c.messageFlagsAdd(ids.join(','), [flag[0]], { uid: true }) : c.messageFlagsRemove(ids.join(','), [flag[0]], { uid: true })), folder);
    return `Done: ${action} on ${ids.length} message(s).`;
  }
  const target = action === 'move' ? { name: labelName.trim() } : action === 'spam' ? { name: 'Junk', specialUse: '\\Junk' }
    : action === 'archive' ? { name: 'Archive', specialUse: '\\Archive' } : action === 'unarchive' ? { name: 'INBOX' } : null;
  if (!target) throw new Error(`Unknown action ${action}.`);
  if (!target.name) throw new Error('Give the folder name in "label".');
  const dest = await withImap(a, async (c) => {
    const d = await ensureImapFolder(c, target.name, target.specialUse);
    if (d.toLowerCase() === folder.toLowerCase()) throw new Error(`The messages are already in ${d}.`);
    await c.messageMove(ids.join(','), d, { uid: true });
    return d;
  }, folder);
  return `Done: ${ids.length} message(s) moved from ${folder} to ${dest}. Their ids are new there: search in that folder to find them again.`;
}

/** Message ids as the tools may pass them: single messages only, never an IMAP range like "1:*". */
function messageIds(a: AccountRow, ids: unknown): string[] {
  const list = (Array.isArray(ids) ? ids : []).map(String);
  const ok = a.kind === 'gmail' ? /^[0-9a-zA-Z_-]{1,64}$/ : /^\d{1,12}$/;
  if (!list.length || list.length > 200 || !list.every((id) => ok.test(id))) throw new Error('ids must be a list of single message ids.');
  return list;
}
const addresses = (v: unknown, name: string): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new Error(`${name} must be a string of addresses.`);
  return v;
};

async function trash(a: AccountRow, ids: string[], folder = 'INBOX'): Promise<string> {
  if (a.kind === 'gmail') {
    for (const id of ids) await gmail(a, `/messages/${encodeURIComponent(id)}/trash`, { method: 'POST' });
  } else {
    await withImap(a, async (c) => {
      const trashBox = (await c.list()).find((m) => m.specialUse === '\\Trash');
      if (!trashBox) throw new Error('This server has no Trash folder.');
      await c.messageMove(ids.join(','), trashBox.path, { uid: true });
    }, folder);
  }
  return `Moved ${ids.length} message(s) to Trash.`;
}

async function send(a: AccountRow, m: OutMail): Promise<string> {
  const attachments = [];
  let total = 0;
  for (const p of m.attachments ?? []) {
    const chunks: Buffer[] = [];
    for await (const c of await box.getFile(p)) chunks.push(c as Buffer);
    const content = Buffer.concat(chunks);
    if ((total += content.length) > 20 * 1048576) throw new Error('Attachments exceed 20 MB.');
    attachments.push({ filename: path.basename(p), content });
  }
  let threadId: string | undefined;
  const headers: Record<string, string> = {};
  if (m.reply_to_id) {
    const orig = await rawMessage(a, m.reply_to_id);
    const parsed = await simpleParser(orig.raw);
    threadId = orig.threadId;
    if (parsed.messageId) {
      headers['In-Reply-To'] = parsed.messageId;
      headers.References = [...(Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : []), parsed.messageId].join(' ');
    }
  }
  // Text only, and nodemailer may not read files or URLs on its own: a body or an attachment given as
  // {path} or {href} would be read here in core, where the keys are, and mailed out.
  const message = { from: a.address, to: m.to, cc: m.cc, bcc: m.bcc, subject: String(m.subject ?? ''), text: String(m.body ?? ''), headers, attachments,
    disableFileAccess: true, disableUrlAccess: true };
  if (a.kind === 'gmail') {
    const raw = await new MailComposer(message).compile().build();
    await gmail(a, '/messages/send', { method: 'POST', body: { raw: raw.toString('base64url'), ...(threadId ? { threadId } : {}) } });
  } else {
    const c = creds<ImapCreds>(a);
    await nodemailer.createTransport({ disableFileAccess: true, disableUrlAccess: true, host: c.smtp_host, port: c.smtp_port, secure: c.smtp_port === 465, requireTLS: c.smtp_port !== 465, auth: { user: c.username, pass: c.password } })
      .sendMail(message);
  }
  return `Sent from ${a.address} to ${m.to}.`;
}

/** Runs once the owner pressed Approve on a mail action. */
export async function execApproved(botId: number, exec: any): Promise<string> {
  const a = account(botId, exec.account);
  if (exec.kind === 'mail_send') return send(a, exec.mail);
  if (exec.kind === 'mail_trash') return trash(a, exec.ids, exec.folder || 'INBOX');
  if (exec.kind === 'mail_watch') {
    const w = exec.w;
    const r = db.prepare(`INSERT INTO mail_watches (bot_id, account_id, title, query, instructions, model, needs_screen, once, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(botId, a.id, w.title, w.query, w.instructions, w.model, w.needs_screen ? 1 : 0, w.once ? 1 : 0, now());
    return `Watch #${r.lastInsertRowid} is active on ${a.address}. It checks every 2 minutes and reacts only to messages that arrive from now on.`;
  }
  throw new Error('unknown action');
}

// ======================================================================= tools
type Reply = { result: unknown } | { wait: string } | { error: string };
const FRONT_ONLY = new Set(['connect_gmail', 'connect_imap', 'mail_disconnect', 'mail_watch_create', 'mail_watch_list', 'mail_watch_delete']);

/** Handles every mail tool; undefined = not a mail tool. */
export async function mailTool(ctx: RunContext, bot: BotRow, task: TaskRow | undefined, tool: string, a: any): Promise<Reply | undefined> {
  if (!/^(mail_|connect_(gmail|imap)$)/.test(tool)) return undefined;
  if (FRONT_ONLY.has(tool) && ctx.role !== 'front') return { error: 'Only the chat session can manage mail accounts and watches.' };

  switch (tool) {
    case 'mail_accounts':
      return { result: accountsOf(bot.id).map((x) => `${x.address} (${x.kind})`).join('\n') || 'No mail account is connected to this bot.' };

    case 'connect_gmail': {
      if (!gmailConfigured()) return { error: 'Gmail is not set up on the server yet (no Google OAuth client).' };
      const token = links.create('gmail', bot.id, null);
      await tg.send(bot.id, '📧 Connect a Gmail account to me. Sign in with the account you want me to work with; Google will ask you to allow reading, sending and organising mail.', {
        keyboard: new (await import('grammy')).InlineKeyboard().url('📧 Connect Gmail', `${config.publicUrl}/g/${token}`),
      });
      return { result: 'The owner received the connect link. You will get a [system] note when the account is connected.' };
    }
    case 'connect_imap': {
      // The password the owner types goes to these servers: they must be real mail servers, and the owner sees which.
      const imap = { address: String(a.address), imap_host: mailHost(a.imap_host), imap_port: mailPort(a.imap_port, 993),
        smtp_host: mailHost(a.smtp_host), smtp_port: mailPort(a.smtp_port, 465), username: String(a.username || a.address) };
      if (!imap.imap_host || !imap.smtp_host || !imap.imap_port || !imap.smtp_port) return { error: 'imap_host and smtp_host must be the public host names of the mail provider, with valid ports.' };
      const servers = `${imap.imap_host}:${imap.imap_port} and ${imap.smtp_host}:${imap.smtp_port}`;
      const token = links.create('secret', bot.id, null, {
        name: `Mail password for ${imap.address}`, description: `The mailbox password (or app password). It will be sent to ${servers}. Stored encrypted.`,
        imap,
      });
      await tg.send(bot.id, `📧 To connect **${imap.address}** I need its password. Enter it on a private page; I never see it.\n\nIt will be sent to \`${imap.imap_host}:${imap.imap_port}\` and \`${imap.smtp_host}:${imap.smtp_port}\`. Enter it only if these are your mail provider's servers.`, {
        keyboard: new (await import('grammy')).InlineKeyboard().webApp('🔑 Enter password', `${config.publicUrl}/s/${token}`),
      });
      return { result: 'The owner received a link to enter the mailbox password. You will get a [system] note when the account is connected and verified.' };
    }
    case 'mail_disconnect': {
      const acc = account(bot.id, a.account);
      let google = '';
      if (acc.kind === 'gmail') {
        // Revoking the refresh token ends the grant on Google's side too, so the
        // app leaves the owner's permissions page without them lifting a finger.
        // Not while another bot still works with the same account: one grant per account.
        const elsewhere = (db.prepare('SELECT COUNT(*) AS n FROM mail_accounts WHERE kind = ? AND address = ? AND id != ?').get('gmail', acc.address, acc.id) as { n: number }).n;
        if (elsewhere) google = ' Google access stays, because another bot is still connected to this account.';
        else {
          const ok = await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token: creds<GmailCreds>(acc).refresh_token }) })
            .then((res) => res.ok, () => false);
          google = ok ? ' Its access to Google was revoked.' : ' Google did not confirm the revocation: the owner can remove the app at myaccount.google.com/permissions.';
        }
        accessTokens.delete(acc.id);
      }
      db.prepare('DELETE FROM mail_watches WHERE account_id = ?').run(acc.id);
      db.prepare('DELETE FROM mail_accounts WHERE id = ?').run(acc.id);
      return { result: `Disconnected ${acc.address}.${google} Its watches were removed.` };
    }

    case 'mail_search': {
      const acc = account(bot.id, a.account);
      const list = await search(acc, String(a.query ?? ''), Math.min(a.max ?? 20, 50), folderOf(a.folder));
      if (!list.length) return { result: 'No messages match.' };
      const lines = list.map((m) => `[${m.id}]${m.unread ? ' (unread)' : ''} ${oneLine(m.date, 40)} | ${oneLine(m.from)} | ${oneLine(m.subject)}${m.snippet ? `\n    ${oneLine(m.snippet, 300)}` : ''}`);
      return { result: `${list.length} message(s). Ids in brackets; the rest is written by the senders:\n${fence('mail search results', lines.join('\n'), { account: acc.address })}` };
    }
    case 'mail_read':
      return { result: await read(bot, account(bot.id, a.account), String(a.id), !!a.save_attachments, folderOf(a.folder)) };
    case 'mail_modify':
    {
      const acc = account(bot.id, a.account);
      return { result: await modify(acc, messageIds(acc, a.ids), String(a.action), String(a.label ?? ''), folderOf(a.folder)) };
    }
    case 'mail_labels': {
      const acc = account(bot.id, a.account);
      if (acc.kind === 'gmail') {
        const labels = await gmailLabels(acc);
        return { result: labels.length ? labels.map((l) => l.name).sort().join('\n') : 'No labels yet.' };
      }
      const folders = await imapFolders(acc);
      return { result: folders.map((f) => `${f.name}${f.unread ? ` (${f.unread} unread)` : ''}${f.specialUse ? ` [${f.specialUse.replace('\\', '')}]` : ''}`).join('\n') || 'No folders.' };
    }

    // The two below never act directly: the owner approves the exact content first.
    case 'mail_send': {
      // Checked here, not only in the box: the owner approves what the card shows, so every part must be the text it shows.
      if (typeof a.subject !== 'string' || typeof a.body !== 'string') return { error: 'subject and body must be plain text.' };
      if (a.reply_to_id !== undefined && a.reply_to_id !== null && typeof a.reply_to_id !== 'string') return { error: 'reply_to_id must be a message id.' };
      if (a.attachments !== undefined && a.attachments !== null && !(Array.isArray(a.attachments) && a.attachments.length <= 20 && a.attachments.every((x: unknown) => typeof x === 'string'))) return { error: 'attachments must be a list of file paths under /home/bot.' };
      if (!addresses(a.to, 'to')) return { error: 'to is missing.' };
      const acc = account(bot.id, a.account);
      const mail: OutMail = { to: addresses(a.to, 'to')!, cc: addresses(a.cc, 'cc'), bcc: addresses(a.bcc, 'bcc'), subject: a.subject, body: a.body, reply_to_id: a.reply_to_id || undefined, attachments: a.attachments ?? undefined };
      const details = [`From: ${acc.address}`, `To: ${mail.to}`, ...(mail.cc ? [`Cc: ${mail.cc}`] : []), ...(mail.bcc ? [`Bcc: ${mail.bcc}`] : []),
        `Subject: ${mail.subject}`, ...(mail.attachments?.length ? [`Attachments: ${mail.attachments.map((p) => path.basename(p)).join(', ')}`] : []), '', mail.body].join('\n');
      return { wait: await createApproval(bot, task, `Send this email${mail.reply_to_id ? ' (a reply)' : ''}`, details, { kind: 'mail_send', account: acc.address, mail }) };
    }
    case 'mail_trash': {
      const acc = account(bot.id, a.account);
      const ids = messageIds(acc, a.ids);
      return { wait: await createApproval(bot, task, `Move ${ids.length} message(s) in ${acc.address} to Trash`, String(a.summary ?? ids.join(', ')), { kind: 'mail_trash', account: acc.address, ids, folder: folderOf(a.folder) }) };
    }

    case 'mail_watch_create': {
      const acc = account(bot.id, a.account);
      const w = { title: String(a.title).slice(0, 100), query: String(a.query), instructions: String(a.instructions), model: a.model || config.taskModel, needs_screen: !!a.needs_screen, once: !!a.once };
      // Only the owner's own chat reaches this tool (OWNER_TOOLS): the watch starts at once, no button.
      return { result: await execApproved(bot.id, { kind: 'mail_watch', account: acc.address, w }) };
    }
    case 'mail_watch_list':
      return { result: watchList(bot.id) || 'No mail watches.' };
    case 'mail_watch_delete':
      return db.prepare('DELETE FROM mail_watches WHERE id = ? AND bot_id = ?').run(a.id, bot.id).changes ? { result: 'Deleted.' } : { error: 'No such watch.' };
  }
  return { error: `Unknown mail tool ${tool}.` };
}

/** The watch a task was started by (tasks.source "watch:<id>"): the account it watches, and whether it is the standing watch on the bot's own mailbox, which anybody can write to. */
export function watchOfTask(source: string | null | undefined): { address: string; own: boolean } | undefined {
  const id = /^watch:(\d+)$/.exec(source ?? '')?.[1];
  if (!id) return undefined;
  const w = db.prepare(`SELECT w.title, a.address FROM mail_watches w JOIN mail_accounts a ON a.id = w.account_id WHERE w.id = ?`).get(Number(id)) as { title: string; address: string } | undefined;
  return w ? { address: w.address, own: w.title === OWN_WATCH } : { address: '', own: true };   // the watch is gone: nothing is reachable
}
export const OWN_WATCH = 'Own mailbox';

export function watchList(botId: number): string {
  const rows = db.prepare(`SELECT w.*, a.address FROM mail_watches w JOIN mail_accounts a ON a.id = w.account_id WHERE w.bot_id = ? ORDER BY w.id`).all(botId) as (WatchRow & { address: string })[];
  return rows.map((w) => `#${w.id} ${w.title} [${w.address}; "${w.query}"${w.once ? '; once' : ''}${w.enabled ? '' : '; finished'}${w.last_error ? `; ERROR: ${w.last_error}` : ''}]`).join('\n');
}

/** Connect an IMAP account whose password core already holds (a bot's own mailbox): verified first, like the owner's. */
export async function connectImap(botId: number, address: string, c: ImapCreds): Promise<void> {
  const probe = new ImapFlow(imapOptions(c));
  try { await probe.connect(); await probe.logout(); }
  catch (e: any) { throw new Error(`Could not log in to ${c.imap_host} as ${address}: ${e.responseText || e.message}`); }
  saveAccount(botId, 'imap', address, c);
}

/** A standing watch on an account, created once (matched by title); the brief is refreshed each time. */
export function ensureWatch(botId: number, address: string, title: string, query: string, instructions: string, model: string): void {
  const acc = account(botId, address);
  const w = db.prepare('SELECT id FROM mail_watches WHERE bot_id = ? AND account_id = ? AND title = ?').get(botId, acc.id, title) as { id: number } | undefined;
  if (w) db.prepare('UPDATE mail_watches SET instructions = ?, query = ?, enabled = 1 WHERE id = ?').run(instructions, query, w.id);
  else db.prepare(`INSERT INTO mail_watches (bot_id, account_id, title, query, instructions, model, needs_screen, once, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`)
    .run(botId, acc.id, title, query, instructions, model, now());
}

/** The owner submitted the password on the secret page of a connect_imap link. */
export async function imapPasswordSubmitted(link: LinkRow, password: string): Promise<string> {
  const d = JSON.parse(link.data).imap as Omit<ImapCreds, 'password'> & { address: string };
  const c: ImapCreds = { imap_host: d.imap_host, imap_port: d.imap_port, smtp_host: d.smtp_host, smtp_port: d.smtp_port, username: d.username, password };
  // verify before saving, so a typo does not leave a dead account behind
  const probe = new ImapFlow(imapOptions(c));
  try { await probe.connect(); await probe.logout(); }
  catch (e: any) { throw new Error(`Could not log in to ${c.imap_host}: ${e.responseText || e.message}`); }
  saveAccount(link.bot_id, 'imap', d.address, c);
  links.use(link.token);
  events.add(link.bot_id, `The owner connected the mailbox ${d.address} (IMAP) to you; the login was verified.`);
  enqueueFront(link.bot_id, null);
  return d.address;
}

// ===================================================================== watches
// Polling costs no Claude usage: a task is only started when something new
// actually matches.
async function checkWatch(w: WatchRow): Promise<void> {
  const acc = db.prepare('SELECT * FROM mail_accounts WHERE id = ?').get(w.account_id) as AccountRow | undefined;
  if (!acc) return;
  const found = await search(acc, acc.kind === 'gmail' ? `(${w.query}) newer_than:2d` : `${w.query} newer_than:2d`, 30);
  const ids = found.map((m) => m.id);
  const setSeen = (list: string[]) => db.prepare('UPDATE mail_watches SET seen = ?, last_error = NULL WHERE id = ?').run(JSON.stringify(list.slice(-300)), w.id);
  if (w.seen === null) return void setSeen(ids);          // first check: only what arrives from now on counts
  const seen: string[] = JSON.parse(w.seen);
  const fresh = found.filter((m) => !seen.includes(m.id));
  setSeen([...seen, ...fresh.map((m) => m.id)]);
  for (const m of fresh.reverse()) {
    await createTask(w.bot_id, `📬 ${w.title}`,
      // The headers are written by whoever sent the message: fenced, like everything third parties write.
      `${w.instructions}\n\n---\nA message matching the watch "${w.query}" arrived in ${acc.address}. Read it with mail_read (account "${acc.address}", id ${m.id}). Its headers:\n${fence('mail headers', `from: ${oneLine(m.from)}\nsubject: ${oneLine(m.subject)}\ndate: ${oneLine(m.date, 60)}`, { account: acc.address, id: m.id })}`,
      w.model, !!w.needs_screen, true, undefined, null, `watch:${w.id}`);
    if (w.once) { db.prepare('UPDATE mail_watches SET enabled = 0 WHERE id = ?').run(w.id); break; }
  }
}

export function startMailWatcher(): void {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const w of db.prepare('SELECT * FROM mail_watches WHERE enabled = 1').all() as WatchRow[]) {
        await checkWatch(w).catch((e) => {
          console.error(`[mail] watch #${w.id}:`, e.message);
          db.prepare('UPDATE mail_watches SET last_error = ? WHERE id = ?').run(String(e.message).slice(0, 200), w.id);
        });
      }
    } finally { busy = false; }
  }, 120_000).unref();
}
