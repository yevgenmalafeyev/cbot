import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });
export const db = new Database(path.join(config.dataDir, 'cbot.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS bots (
  id           INTEGER PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  token_enc    BLOB,                 -- NULL for the main bot (token comes from the environment)
  instructions TEXT NOT NULL DEFAULT '',
  session_id   TEXT,                 -- the chat-facing Claude session
  created_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id            INTEGER PRIMARY KEY,
  bot_id        INTEGER NOT NULL REFERENCES bots(id),
  title         TEXT NOT NULL,
  instructions  TEXT NOT NULL,
  model         TEXT NOT NULL,
  needs_screen  INTEGER NOT NULL,
  status        TEXT NOT NULL,       -- queued | running | waiting | done | failed | cancelled | interrupted
  session_id    TEXT,
  resume        INTEGER NOT NULL DEFAULT 0,   -- 1: continue session_id instead of starting over
  status_msg_id INTEGER,
  progress      TEXT,
  result        TEXT,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER
);
CREATE TABLE IF NOT EXISTS requests (
  id          TEXT PRIMARY KEY,
  bot_id      INTEGER NOT NULL REFERENCES bots(id),
  task_id     INTEGER,
  kind        TEXT NOT NULL,         -- question | help | secret | approval
  payload     TEXT NOT NULL,         -- JSON
  status      TEXT NOT NULL,         -- pending | done | cancelled
  result      TEXT,
  tg_msg_id   INTEGER,
  created_at  INTEGER NOT NULL,
  reminded_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS links (
  token      TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,          -- help | secret | download
  bot_id     INTEGER NOT NULL,
  request_id TEXT,
  data       TEXT NOT NULL DEFAULT '{}',
  claim      TEXT,                   -- cookie value of the browser that opened it first
  used       INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS secrets (
  name        TEXT PRIMARY KEY,
  value_enc   BLOB NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS schedules (
  id           INTEGER PRIMARY KEY,
  bot_id       INTEGER NOT NULL REFERENCES bots(id),
  title        TEXT NOT NULL,
  instructions TEXT NOT NULL,
  cron         TEXT,                 -- 5-field cron in the configured timezone; NULL for a one-off
  model        TEXT NOT NULL,
  needs_screen INTEGER NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  next_run     INTEGER,              -- ms epoch; for a one-off this is its time
  last_run     INTEGER,
  last_task_id INTEGER,
  created_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (   -- notes for a bot's chat session, delivered with its next turn
  id     INTEGER PRIMARY KEY,
  bot_id INTEGER NOT NULL,
  text   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chats (    -- where a bot talks besides the owner's own chat: a team member's private chat, or a group it listens in
  bot_id     INTEGER NOT NULL REFERENCES bots(id),
  chat_id    INTEGER NOT NULL,         -- Telegram chat id: the person's user id, or the group's (negative) id
  kind       TEXT NOT NULL,            -- member | group
  title      TEXT NOT NULL,            -- the person's name, or the group's title
  open       INTEGER NOT NULL DEFAULT 0,   -- group: 1 = anyone in it may address the bot; 0 = the owner and listed members only
  session_id TEXT,                     -- this chat's own Claude session
  memory_at  INTEGER NOT NULL DEFAULT 0,   -- group: when what was said there last reached the memory file (a turn or a digest)
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (bot_id, chat_id)
);
CREATE TABLE IF NOT EXISTS group_log ( -- what was said in a listened group; shown to the bot when it is addressed, digested into memory otherwise
  id      INTEGER PRIMARY KEY,
  bot_id  INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  who     TEXT NOT NULL,
  text    TEXT NOT NULL,
  at      INTEGER NOT NULL,
  seen    INTEGER NOT NULL DEFAULT 0   -- 1: a chat turn or a digest has read it
);
CREATE TABLE IF NOT EXISTS knocks (    -- strangers and groups the owner was asked about; each once
  bot_id  INTEGER NOT NULL,
  peer_id INTEGER NOT NULL,
  at      INTEGER NOT NULL,
  PRIMARY KEY (bot_id, peer_id)
);
`);
// Recent chat messages by Telegram id, so a reaction or a quote can be tied to
// its text. Message ids count per chat, so the table is keyed by chat too; an
// older table without the chat column (a month's cache at most) is dropped.
if ((db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).some((c) => c.name === 'msg_id') &&
    !(db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).some((c) => c.name === 'chat_id')) db.exec('DROP TABLE messages');
db.exec(`
CREATE TABLE IF NOT EXISTS messages (
  bot_id     INTEGER NOT NULL,
  chat_id    INTEGER NOT NULL,
  msg_id     INTEGER NOT NULL,
  who        TEXT NOT NULL,           -- bot | human
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, chat_id, msg_id)
);
`);

export interface BotRow {
  id: number; slug: string; name: string; token_enc: Buffer | null; instructions: string; session_id: string | null; created_at: number;
  /** 1: the owner wants to hear this bot: its messages go out as voice messages (speech.ts) */
  voice: number;
  /** language of spoken replies ("pt-PT", "uk", or an Azure voice name); NULL: guessed from each text */
  voice_lang: string | null;
  /** 1: a task started from chat gets a live-edited "Working" status message; off until the owner turns it on */
  status_msgs: number;
}
for (const col of ['voice INTEGER NOT NULL DEFAULT 0', 'voice_lang TEXT', 'status_msgs INTEGER NOT NULL DEFAULT 0']) {
  try { db.exec(`ALTER TABLE bots ADD COLUMN ${col}`); } catch { /* already there */ }
}
// source: what started a task: schedule:<id>, watch:<id> (a mail watch), bot:<id> (handed over by another bot); NULL: asked in a chat (chat_id)
for (const col of ['unattended INTEGER NOT NULL DEFAULT 0', 'quiet INTEGER NOT NULL DEFAULT 0', 'resume_note TEXT', 'auto_approve INTEGER NOT NULL DEFAULT 0', 'chat_id INTEGER', 'ask_msg_id INTEGER', 'source TEXT']) {
  try { db.exec(`ALTER TABLE tasks ADD COLUMN ${col}`); } catch { /* already there */ }
}
// Which chat a request's message is in, and which chat's session an event is
// for. NULL in rows from before the team feature means the owner's own chat.
for (const t of ['requests', 'events']) {
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN chat_id INTEGER`); } catch { /* already there */ }
}
// Whether a team chat may use the owner's data (the bot's mailboxes, the stored secrets): the owner's switch, /trust.
// Chats that existed before the switch keep what they had; new ones start without.
try { db.exec('ALTER TABLE chats ADD COLUMN owner_data INTEGER NOT NULL DEFAULT 0'); db.exec('UPDATE chats SET owner_data = 1'); } catch { /* already there */ }
// Which bot may type which secret on its screen (type_secret): the bot the owner entered it for, and any other
// after the owner's one tap. Seeded with the bot that asked for each secret.
if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'secret_grants'`).get()) {
  db.exec('CREATE TABLE secret_grants (name TEXT NOT NULL, bot_id INTEGER NOT NULL, PRIMARY KEY (name, bot_id))');
  for (const r of db.prepare(`SELECT bot_id, payload FROM requests WHERE kind = 'secret' AND status = 'done'`).all() as { bot_id: number; payload: string }[]) {
    try { const name = JSON.parse(r.payload).name; if (name) db.prepare('INSERT OR IGNORE INTO secret_grants (name, bot_id) VALUES (?, ?)').run(String(name), r.bot_id); } catch { /* an odd row */ }
  }
}
// The one host a secret may be sent to in API calls (http.ts); NULL until the owner binds it.
try { db.exec('ALTER TABLE secrets ADD COLUMN host TEXT'); } catch { /* already there */ }
// The Telegram message id of a logged group line, so the bot can react to or reply to it later.
try { db.exec('ALTER TABLE group_log ADD COLUMN msg_id INTEGER'); } catch { /* already there */ }

// Full-text index over finished tasks (brief and result), so a bot can recall
// what it did and found earlier. Rebuilt row by row as tasks finish.
let fts = true;
try {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS task_fts USING fts5(task_id UNINDEXED, bot_id UNINDEXED, title, body, tokenize='unicode61 remove_diacritics 2')`);
} catch (e: any) {
  fts = false;
  console.error('[db] full-text search unavailable:', e.message);
}
export const hasFts = () => fts;

export interface TaskRow {
  id: number; bot_id: number; title: string; instructions: string; model: string; needs_screen: number;
  status: string; session_id: string | null; resume: number; status_msg_id: number | null; progress: string | null;
  result: string | null; created_at: number; started_at: number | null; finished_at: number | null;
  /** the chat its status and result go to; NULL (older rows) means the owner's own chat */
  chat_id: number | null;
  /** the Telegram message that asked for it, when one did: what its result, messages and questions reply to */
  ask_msg_id: number | null;
  /** 1: started by a schedule or by arriving mail, not by the owner just now */
  unattended: number;
  /** set by the task itself: it found nothing the owner needs to hear about */
  quiet: number;
  /** what started it: schedule:<id>, watch:<id>, bot:<id>; NULL: asked in a chat */
  source: string | null;
  /** what to tell a paused (waiting) task when it is resumed: the owner's answer */
  resume_note: string | null;
  /** 1: the owner approved every further approval request of this task in advance */
  auto_approve: number;
}
export interface ScheduleRow {
  id: number; bot_id: number; title: string; instructions: string; cron: string | null; model: string; needs_screen: number;
  enabled: number; next_run: number | null; last_run: number | null; last_task_id: number | null; created_at: number;
}
export interface RequestRow { id: string; bot_id: number; task_id: number | null; kind: string; payload: string; status: string; result: string | null; tg_msg_id: number | null; created_at: number; reminded_at: number; chat_id: number | null }
export type ChatKind = 'owner' | 'member' | 'group';
/** A chat a bot talks in. The owner's own chat is synthesised from the bot row (chats.owner), the others are rows. */
export interface ChatRow {
  bot_id: number; chat_id: number; kind: ChatKind; title: string; open: number; session_id: string | null; memory_at: number; added_at: number;
  /** 1: tasks and sessions of this chat may use the bot's mailboxes and the stored secrets (the owner's /trust); the owner's own chats always may */
  owner_data: number;
}
export interface GroupLogRow { id: number; bot_id: number; chat_id: number; who: string; text: string; at: number; seen: number; msg_id: number | null }
export interface LinkRow { token: string; kind: string; bot_id: number; request_id: string | null; data: string; claim: string | null; used: number; expires_at: number }

// ------------------------------------------------------------------ encryption
// AES-256-GCM, layout: 12-byte nonce | 16-byte tag | ciphertext
export function encrypt(plain: string): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', config.masterKey, iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
export function decrypt(blob: Buffer): string {
  const d = crypto.createDecipheriv('aes-256-gcm', config.masterKey, blob.subarray(0, 12));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString('utf8');
}

export const newToken = () => crypto.randomBytes(32).toString('base64url');
export const now = () => Date.now();

// --------------------------------------------------------------------- helpers
export const bots = {
  // `deleted` is added by fleet.ts; rows of deleted bots stay because tasks refer to them
  all: () => (db.prepare('SELECT * FROM bots ORDER BY id').all() as (BotRow & { deleted?: number })[]).filter((b) => !b.deleted) as BotRow[],
  get: (id: number) => db.prepare('SELECT * FROM bots WHERE id = ?').get(id) as BotRow | undefined,
  ensureMain(): BotRow {
    db.prepare(`INSERT OR IGNORE INTO bots (slug, name, created_at) VALUES ('main', 'Main', ?)`).run(now());
    return db.prepare(`SELECT * FROM bots WHERE slug = 'main'`).get() as BotRow;
  },
  setSession: (id: number, sid: string | null) => db.prepare('UPDATE bots SET session_id = ? WHERE id = ?').run(sid, id),
  setVoice: (id: number, on: boolean) => db.prepare('UPDATE bots SET voice = ? WHERE id = ?').run(on ? 1 : 0, id),
  setVoiceLang: (id: number, lang: string | null) => db.prepare('UPDATE bots SET voice_lang = ? WHERE id = ?').run(lang, id),
  setStatusMsgs: (id: number, on: boolean) => db.prepare('UPDATE bots SET status_msgs = ? WHERE id = ?').run(on ? 1 : 0, id),
  token: (b: BotRow) => (b.token_enc ? decrypt(b.token_enc) : config.mainBotToken),
  home: (b: BotRow) => `/home/bot/bots/${b.slug}`,
  // X display number; VNC is on 5900 + this
  display: (b: BotRow) => 10 + b.id,
};

export const tasks = {
  get: (id: number) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined,
  create(botId: number, title: string, instructions: string, model: string, needsScreen: boolean, unattended = false, chatId = config.ownerId, askMsgId: number | null = null, source: string | null = null): TaskRow {
    const r = db.prepare(`INSERT INTO tasks (bot_id, title, instructions, model, needs_screen, unattended, chat_id, ask_msg_id, source, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`).run(botId, title, instructions, model, needsScreen ? 1 : 0, unattended ? 1 : 0, chatId, askMsgId, source, now());
    return tasks.get(Number(r.lastInsertRowid))!;
  },
  update(id: number, fields: Partial<TaskRow>) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => (fields as Record<string, unknown>)[k]), id);
  },
  byStatus: (status: string) => db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY id').all(status) as TaskRow[],
  recent: (botId: number, limit = 15) =>
    db.prepare('SELECT * FROM tasks WHERE bot_id = ? ORDER BY id DESC LIMIT ?').all(botId, limit) as TaskRow[],

  // ------------------------------------------------------------ recall (FTS)
  /** (Re)index one finished task. */
  index(t: TaskRow) {
    if (!fts) return;
    db.prepare('DELETE FROM task_fts WHERE task_id = ?').run(t.id);
    db.prepare('INSERT INTO task_fts (task_id, bot_id, title, body) VALUES (?, ?, ?, ?)')
      .run(t.id, t.bot_id, t.title, `${t.instructions}\n\n${t.result ?? ''}`);
  },
  /** Index finished tasks that are not in the index yet (first start after the upgrade). */
  indexMissing() {
    if (!fts) return;
    const rows = db.prepare(`SELECT * FROM tasks WHERE status IN ('done', 'failed') AND id NOT IN (SELECT task_id FROM task_fts)`).all() as TaskRow[];
    for (const t of rows) tasks.index(t);
    if (rows.length) console.log(`[db] indexed ${rows.length} earlier task(s) for recall`);
  },
  /**
   * Full-text search over a bot's finished tasks. Words are matched as prefixes,
   * all of them must occur. Falls back to a plain substring match when the
   * query cannot be turned into an FTS expression or FTS is unavailable.
   */
  search(botId: number, query: string, limit = 8): { task: TaskRow; snippet: string }[] {
    const words = query.replace(/["'*^:()]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 12);
    if (!words.length) return [];
    if (fts) {
      try {
        const match = words.map((w) => `"${w}"*`).join(' ');
        const rows = db.prepare(`SELECT task_id, snippet(task_fts, 3, '[', ']', '…', 24) AS snippet FROM task_fts
          WHERE task_fts MATCH ? AND bot_id = ? ORDER BY rank LIMIT ?`).all(match, botId, limit) as { task_id: number; snippet: string }[];
        return rows.map((r) => ({ task: tasks.get(r.task_id)!, snippet: r.snippet })).filter((r) => r.task);
      } catch { /* odd query: fall through to LIKE */ }
    }
    const like = `%${words[0]}%`;
    const rows = db.prepare(`SELECT * FROM tasks WHERE bot_id = ? AND status IN ('done', 'failed') AND (title LIKE ? OR instructions LIKE ? OR result LIKE ?) ORDER BY id DESC LIMIT ?`)
      .all(botId, like, like, like, limit) as TaskRow[];
    return rows.map((t) => ({ task: t, snippet: (t.result ?? t.instructions).slice(0, 160) }));
  },
};

export const schedules = {
  get: (id: number) => db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined,
  forBot: (botId: number) => db.prepare('SELECT * FROM schedules WHERE bot_id = ? ORDER BY id').all(botId) as ScheduleRow[],
  due: () => db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_run IS NOT NULL AND next_run <= ? ORDER BY next_run').all(now()) as ScheduleRow[],
  create(botId: number, f: { title: string; instructions: string; cron: string | null; model: string; needsScreen: boolean; nextRun: number }): ScheduleRow {
    const r = db.prepare(`INSERT INTO schedules (bot_id, title, instructions, cron, model, needs_screen, next_run, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(botId, f.title, f.instructions, f.cron, f.model, f.needsScreen ? 1 : 0, f.nextRun, now());
    return schedules.get(Number(r.lastInsertRowid))!;
  },
  update(id: number, fields: Partial<ScheduleRow>) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    db.prepare(`UPDATE schedules SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => (fields as Record<string, unknown>)[k]), id);
  },
  delete: (id: number) => db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0,
};

export const requests = {
  get: (id: string) => db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as RequestRow | undefined,
  /** chatId: the chat the request's message goes to; the owner's own chat unless said otherwise. */
  create(botId: number, taskId: number | null, kind: string, payload: unknown, chatId = config.ownerId): RequestRow {
    const id = crypto.randomBytes(9).toString('base64url');
    db.prepare(`INSERT INTO requests (id, bot_id, task_id, kind, payload, status, chat_id, created_at, reminded_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(id, botId, taskId, kind, JSON.stringify(payload), chatId, now(), now());
    return requests.get(id)!;
  },
  pending: () => db.prepare(`SELECT * FROM requests WHERE status = 'pending' ORDER BY created_at`).all() as RequestRow[],
  forTask: (taskId: number) => db.prepare('SELECT * FROM requests WHERE task_id = ?').all(taskId) as RequestRow[],
  pendingForTask: (taskId: number) =>
    db.prepare(`SELECT * FROM requests WHERE status = 'pending' AND task_id = ?`).all(taskId) as RequestRow[],
  /** questions of tasks whose chat this is */
  pendingQuestions: (botId: number, chatId = config.ownerId) =>
    db.prepare(`SELECT * FROM requests WHERE status = 'pending' AND kind = 'question' AND bot_id = ? AND COALESCE(chat_id, ?) = ?`).all(botId, config.ownerId, chatId) as RequestRow[],
  /** questions and approval cards of tasks whose chat this is: what a message in the chat can answer */
  pendingAnswerable: (botId: number, chatId = config.ownerId) =>
    db.prepare(`SELECT * FROM requests WHERE status = 'pending' AND kind IN ('question', 'approval') AND bot_id = ? AND COALESCE(chat_id, ?) = ?`).all(botId, config.ownerId, chatId) as RequestRow[],
  byMessage: (botId: number, chatId: number, msgId: number) =>
    db.prepare(`SELECT * FROM requests WHERE status = 'pending' AND bot_id = ? AND COALESCE(chat_id, ?) = ? AND tg_msg_id = ?`).get(botId, config.ownerId, chatId, msgId) as RequestRow | undefined,
  setMessage: (id: string, msgId: number) => db.prepare('UPDATE requests SET tg_msg_id = ? WHERE id = ?').run(msgId, id),
  setReminded: (id: string) => db.prepare('UPDATE requests SET reminded_at = ? WHERE id = ?').run(now(), id),
  finish: (id: string, status: 'done' | 'cancelled', result: string) =>
    db.prepare(`UPDATE requests SET status = ?, result = ? WHERE id = ? AND status = 'pending'`).run(status, result, id).changes > 0,
};

export const links = {
  create(kind: string, botId: number, requestId: string | null, data: unknown = {}): string {
    const token = newToken();
    db.prepare('INSERT INTO links (token, kind, bot_id, request_id, data, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(token, kind, botId, requestId, JSON.stringify(data), now() + config.linkTtlMs);
    return token;
  },
  // Only live links are ever returned: unexpired and not used up.
  get(token: string, kind: string): LinkRow | undefined {
    return db.prepare('SELECT * FROM links WHERE token = ? AND kind = ? AND used = 0 AND expires_at > ?')
      .get(token, kind, now()) as LinkRow | undefined;
  },
  claim: (token: string, cookie: string) =>
    db.prepare('UPDATE links SET claim = ? WHERE token = ? AND claim IS NULL').run(cookie, token).changes > 0,
  use: (token: string) => db.prepare('UPDATE links SET used = 1 WHERE token = ?').run(token),
  forRequest: (requestId: string) =>
    (db.prepare('SELECT token FROM links WHERE request_id = ? AND used = 0 AND expires_at > ?').get(requestId, now()) as { token: string } | undefined)?.token,
  useForRequest: (requestId: string) => db.prepare('UPDATE links SET used = 1 WHERE request_id = ?').run(requestId),
  purge: () => db.prepare('DELETE FROM links WHERE expires_at < ?').run(now() - 7 * 86400_000),
};

export const secrets = {
  names: () => db.prepare('SELECT name, description, host, updated_at FROM secrets ORDER BY name').all() as { name: string; description: string; host: string | null; updated_at: number }[],
  /** host: where the value may be sent in API calls; a new value keeps the old binding when none is given */
  set: (name: string, value: string, description: string, host: string | null = null) =>
    db.prepare(`INSERT INTO secrets (name, value_enc, description, host, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET value_enc = excluded.value_enc, description = excluded.description, host = COALESCE(excluded.host, secrets.host), updated_at = excluded.updated_at`)
      .run(name, encrypt(value), description, host, now()),
  host: (name: string) => (db.prepare('SELECT host FROM secrets WHERE name = ?').get(name) as { host: string | null } | undefined)?.host ?? null,
  setHost: (name: string, host: string) => db.prepare('UPDATE secrets SET host = ? WHERE name = ?').run(host, name),
  get(name: string): string | undefined {
    const row = db.prepare('SELECT value_enc FROM secrets WHERE name = ?').get(name) as { value_enc: Buffer } | undefined;
    return row && decrypt(row.value_enc);
  },
  delete: (name: string) => { db.prepare('DELETE FROM secret_grants WHERE name = ?').run(name); return db.prepare('DELETE FROM secrets WHERE name = ?').run(name).changes > 0; },
  /** whether this bot may type the secret on its screen without asking the owner */
  granted: (name: string, botId: number) => !!db.prepare('SELECT 1 FROM secret_grants WHERE name = ? AND bot_id = ?').get(name, botId),
  grant: (name: string, botId: number) => db.prepare('INSERT OR IGNORE INTO secret_grants (name, bot_id) VALUES (?, ?)').run(name, botId),
};

export const events = {
  /** a note for the session of one of the bot's chats; the owner's own chat unless said otherwise */
  add: (botId: number, text: string, chatId = config.ownerId) => db.prepare('INSERT INTO events (bot_id, text, chat_id) VALUES (?, ?, ?)').run(botId, text, chatId),
  // read and clear in one go
  drain(botId: number, chatId = config.ownerId): string[] {
    const rows = db.prepare('SELECT id, text FROM events WHERE bot_id = ? AND COALESCE(chat_id, ?) = ? ORDER BY id').all(botId, config.ownerId, chatId) as { id: number; text: string }[];
    if (rows.length) db.prepare(`DELETE FROM events WHERE bot_id = ? AND COALESCE(chat_id, ?) = ? AND id <= ?`).run(botId, config.ownerId, chatId, rows[rows.length - 1].id);
    return rows.map((r) => r.text);
  },
};

// ---------------------------------------------------------------------- team
// The people and groups a bot works with besides the owner. The owner's own
// Telegram chat is not a row: its session lives on the bot row, and it is
// always there. The owner on another service (known by email, config.ownerEmails)
// gets a row of kind 'owner' with its own session, and the same standing.
export const chats = {
  owner: (b: BotRow): ChatRow => ({ bot_id: b.id, chat_id: config.ownerId, kind: 'owner', title: 'the owner', open: 0, session_id: b.session_id, memory_at: 0, added_at: b.created_at, owner_data: 1 }),
  get(botId: number, chatId: number): ChatRow | undefined {
    if (chatId === config.ownerId) { const b = bots.get(botId); return b && chats.owner(b); }
    return db.prepare('SELECT * FROM chats WHERE bot_id = ? AND chat_id = ?').get(botId, chatId) as ChatRow | undefined;
  },
  /** members and groups of one bot (not the owner's chats) */
  forBot: (botId: number) => db.prepare(`SELECT * FROM chats WHERE bot_id = ? AND kind != 'owner' ORDER BY kind, added_at`).all(botId) as ChatRow[],
  /** the owner's chat on another service, made on first contact */
  ensureOwner(botId: number, chatId: number): void {
    db.prepare(`INSERT INTO chats (bot_id, chat_id, kind, title, open, added_at) VALUES (?, ?, 'owner', 'the owner', 0, ?)
      ON CONFLICT(bot_id, chat_id) DO UPDATE SET kind = 'owner', title = 'the owner'`).run(botId, chatId, now());
  },
  groups: () => db.prepare(`SELECT * FROM chats WHERE kind = 'group'`).all() as ChatRow[],
  add(botId: number, chatId: number, kind: 'member' | 'group', title: string, open = false): void {
    db.prepare(`INSERT INTO chats (bot_id, chat_id, kind, title, open, added_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_id, chat_id) DO UPDATE SET kind = excluded.kind, title = excluded.title, open = excluded.open`).run(botId, chatId, kind, title.slice(0, 120), open ? 1 : 0, now());
  },
  remove: (botId: number, chatId: number) => db.prepare('DELETE FROM chats WHERE bot_id = ? AND chat_id = ?').run(botId, chatId).changes > 0,
  setOpen: (botId: number, chatId: number, open: boolean) => db.prepare('UPDATE chats SET open = ? WHERE bot_id = ? AND chat_id = ?').run(open ? 1 : 0, botId, chatId),
  setOwnerData: (botId: number, chatId: number, on: boolean) => db.prepare(`UPDATE chats SET owner_data = ? WHERE bot_id = ? AND chat_id = ? AND kind != 'owner'`).run(on ? 1 : 0, botId, chatId).changes > 0,
  setTitle: (botId: number, chatId: number, title: string) => db.prepare('UPDATE chats SET title = ? WHERE bot_id = ? AND chat_id = ?').run(title.slice(0, 120), botId, chatId),
  setSession(botId: number, chatId: number, sid: string | null): void {
    if (chatId === config.ownerId) bots.setSession(botId, sid);
    else db.prepare('UPDATE chats SET session_id = ? WHERE bot_id = ? AND chat_id = ?').run(sid, botId, chatId);
  },
  touchMemory: (botId: number, chatId: number) => db.prepare('UPDATE chats SET memory_at = ? WHERE bot_id = ? AND chat_id = ?').run(now(), botId, chatId),
};

// What was said in a listened group. A turn of the group's session reads the
// newest unseen lines; the digest reads the oldest; both mark what they read.
const LOG_KEEP_MS = 30 * 86400_000;
export const groupLog = {
  /** seen: the bot's own messages go in already read, as context for the next turn and the addressing filter */
  add: (botId: number, chatId: number, who: string, text: string, msgId: number | null = null, seen = false) =>
    db.prepare('INSERT INTO group_log (bot_id, chat_id, who, text, at, msg_id, seen) VALUES (?, ?, ?, ?, ?, ?, ?)').run(botId, chatId, who.slice(0, 80), text.slice(0, 4000), now(), msgId, seen ? 1 : 0),
  /** the latest lines, seen or not, newest last; `search`: only lines containing it (case-insensitive) */
  recent: (botId: number, chatId: number, limit: number, search = ''): GroupLogRow[] =>
    db.prepare(`SELECT * FROM (SELECT * FROM group_log WHERE bot_id = ? AND chat_id = ? AND (? = '' OR lower(text) LIKE ? OR lower(who) LIKE ?) ORDER BY id DESC LIMIT ?) ORDER BY id`)
      .all(botId, chatId, search, `%${search.toLowerCase()}%`, `%${search.toLowerCase()}%`, limit) as GroupLogRow[],
  countUnseen: (botId: number, chatId: number) =>
    (db.prepare('SELECT COUNT(*) AS n FROM group_log WHERE bot_id = ? AND chat_id = ? AND seen = 0').get(botId, chatId) as { n: number }).n,
  /** unseen lines, oldest first; `newest` picks from the end of the backlog instead of its start */
  unseen: (botId: number, chatId: number, limit: number, newest = false): GroupLogRow[] =>
    db.prepare(`SELECT * FROM (SELECT * FROM group_log WHERE bot_id = ? AND chat_id = ? AND seen = 0 ORDER BY id ${newest ? 'DESC' : 'ASC'} LIMIT ?) ORDER BY id`).all(botId, chatId, limit) as GroupLogRow[],
  markSeen(ids: number[]): void {
    if (!ids.length) return;
    db.prepare(`UPDATE group_log SET seen = 1 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  },
  purge: () => db.prepare('DELETE FROM group_log WHERE seen = 1 AND at < ?').run(now() - LOG_KEEP_MS),
};

/** A stranger who wrote, or a group the bot found itself in: the owner is asked once about each. */
export const knocks = {
  seen: (botId: number, peerId: number) => !!db.prepare('SELECT 1 FROM knocks WHERE bot_id = ? AND peer_id = ?').get(botId, peerId),
  mark: (botId: number, peerId: number) => db.prepare('INSERT OR REPLACE INTO knocks (bot_id, peer_id, at) VALUES (?, ?, ?)').run(botId, peerId, now()),
  forget: (botId: number, peerId: number) => db.prepare('DELETE FROM knocks WHERE bot_id = ? AND peer_id = ?').run(botId, peerId),
};

// Telegram tells a bot which message was reacted to, not what it said; the
// text is looked up here. A month is kept, which is longer than anyone reacts.
const MESSAGE_KEEP_MS = 30 * 86400_000;
export const messages = {
  put(botId: number, chatId: number, msgId: number, who: 'bot' | 'human', text: string): void {
    db.prepare('INSERT OR REPLACE INTO messages (bot_id, chat_id, msg_id, who, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(botId, chatId, msgId, who, text.slice(0, 2000), now());
    if (Math.random() < 0.01) db.prepare('DELETE FROM messages WHERE created_at < ?').run(now() - MESSAGE_KEEP_MS);
  },
  /** what people themselves wrote in a chat since `since`: core's own record of it, which nothing in the box can write */
  saidSince: (botId: number, chatId: number, since: number) =>
    (db.prepare(`SELECT text FROM messages WHERE bot_id = ? AND chat_id = ? AND who = 'human' AND created_at > ?`).all(botId, chatId, since) as { text: string }[]).map((r) => r.text),
  get: (botId: number, chatId: number, msgId: number) =>
    db.prepare('SELECT who, text FROM messages WHERE bot_id = ? AND chat_id = ? AND msg_id = ?').get(botId, chatId, msgId) as { who: 'bot' | 'human'; text: string } | undefined,
};

// ---------------------------------------------------------- external channels
// A bot may also talk through a bridge: a separate process per bot and chat
// service (Google Chat today) that speaks that service and knows core only
// through the door in channel.ts. Everything core keeps is keyed by integers,
// as Telegram's ids are; people, groups and messages that live elsewhere get
// internal ids above EXT_BASE, far from any Telegram id, mapped here, so that
// the rest of core never needs to know where a chat is.
export const EXT_BASE = 2 ** 40;
/** The owner: their Telegram id, or a person on another service whose email is one of theirs. */
export const isOwner = (id: number | null | undefined): boolean => {
  if (id === config.ownerId) return true;
  if (!id || id < EXT_BASE || !config.ownerEmails.length) return false;
  const p = peers.get(id);
  return !!p && p.kind === 'person' && !!p.email && config.ownerEmails.includes(p.email.toLowerCase());
};
export const isExternal = (id: number | null | undefined) => (id ?? 0) >= EXT_BASE;
db.exec(`
CREATE TABLE IF NOT EXISTS channels (  -- a bot's bridge to another chat service, authenticated by a token the owner hands the bridge
  bot_id     INTEGER NOT NULL REFERENCES bots(id),
  channel    TEXT NOT NULL,             -- gchat
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seen_at    INTEGER,                   -- the bridge's last call
  me         TEXT,                      -- the bot's own identity on that service (JSON: ext, name)
  PRIMARY KEY (bot_id, channel)
);
CREATE TABLE IF NOT EXISTS peers (     -- a person or a group on another service, with its internal id
  id         INTEGER PRIMARY KEY,
  channel    TEXT NOT NULL,
  kind       TEXT NOT NULL,             -- person | group
  ext        TEXT NOT NULL,             -- the service's own id (users/123, spaces/AAA)
  title      TEXT NOT NULL DEFAULT '',
  email      TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (channel, ext)
);
CREATE TABLE IF NOT EXISTS peer_msgs ( -- a message on another service, with its internal id (unique, unlike Telegram's per-chat ids)
  id         INTEGER PRIMARY KEY,
  ext        TEXT NOT NULL UNIQUE,
  thread     TEXT,                      -- the service's thread, where it has them
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pages (     -- pages a bot put on the web: an unguessable address, 30 days or until the bot takes them down
  token      TEXT PRIMARY KEY,
  bot_id     INTEGER NOT NULL,
  title      TEXT NOT NULL,
  entry      TEXT NOT NULL,            -- the file /p/<token>/ shows
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (      -- tokens of one Claude run on one model (a run that used two models has two rows)
  id          INTEGER PRIMARY KEY,
  bot_id      INTEGER NOT NULL,
  role        TEXT NOT NULL,          -- front | task | review | judge
  task_id     INTEGER,
  model       TEXT NOT NULL,          -- as the API names it, e.g. claude-opus-5-5
  input       INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cache_read  INTEGER NOT NULL,
  output      INTEGER NOT NULL,
  cost        REAL NOT NULL,          -- what the run would have cost at list prices, USD
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_at ON usage (at);
CREATE TABLE IF NOT EXISTS quota (      -- samples of the subscription's limits, as Claude reports them for the whole account
  at            INTEGER PRIMARY KEY,
  week_pct      REAL NOT NULL,
  week_resets   INTEGER NOT NULL,
  session_pct   REAL,
  session_resets INTEGER,
  scoped        TEXT NOT NULL DEFAULT '[]'   -- JSON: other weekly limits, e.g. per model
);
CREATE TABLE IF NOT EXISTS usage_watch (  -- when the main bot last looked at the usage for the owner
  at INTEGER NOT NULL
);
`);
// What each run was, for finding work that could run less often or on a cheaper model:
// run_id groups the rows of one run, trigger says what started a chat turn or a digest
// (a task's origin is tasks.source), calls counts the model's API calls.
// cache_write_5m is the part of cache_write cached for 5 minutes, web_searches
// the model's web searches; exact = 1 when the row is the CLI's own totals for
// the run and cost its own figure (0: added up from its events, priced by usage.ts).
for (const col of ['run_id TEXT', 'chat_id INTEGER', 'trigger TEXT', 'ok INTEGER', 'duration_ms INTEGER', 'calls INTEGER', 'cache_write_5m INTEGER', 'web_searches INTEGER', 'exact INTEGER']) {
  try { db.exec(`ALTER TABLE usage ADD COLUMN ${col}`); } catch { /* already there */ }
}
export interface ChannelRow { bot_id: number; channel: string; token_hash: string; created_at: number; seen_at: number | null; me: string | null }
export interface PeerRow { id: number; channel: string; kind: 'person' | 'group'; ext: string; title: string; email: string | null; created_at: number }

const tokenHash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
export const channels = {
  /** Make (or replace) a bot's bridge token for a service. Returns the token, shown once. */
  create(botId: number, channel: string): string {
    const token = newToken();
    db.prepare(`INSERT INTO channels (bot_id, channel, token_hash, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(bot_id, channel) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, seen_at = NULL, me = NULL`).run(botId, channel, tokenHash(token), now());
    return token;
  },
  auth: (token: string) => db.prepare('SELECT * FROM channels WHERE token_hash = ?').get(tokenHash(token)) as ChannelRow | undefined,
  forBot: (botId: number) => db.prepare('SELECT * FROM channels WHERE bot_id = ? ORDER BY channel').all(botId) as ChannelRow[],
  get: (botId: number, channel: string) => db.prepare('SELECT * FROM channels WHERE bot_id = ? AND channel = ?').get(botId, channel) as ChannelRow | undefined,
  remove: (botId: number, channel: string) => db.prepare('DELETE FROM channels WHERE bot_id = ? AND channel = ?').run(botId, channel).changes > 0,
  seen: (botId: number, channel: string, me?: { ext: string; name: string }) =>
    db.prepare('UPDATE channels SET seen_at = ?, me = COALESCE(?, me) WHERE bot_id = ? AND channel = ?').run(now(), me ? JSON.stringify(me) : null, botId, channel),
};

/** The next free internal id above EXT_BASE in a table. */
const nextExt = (table: string) => Math.max(EXT_BASE, (db.prepare(`SELECT MAX(id) AS m FROM ${table}`).get() as { m: number | null }).m ?? 0) + 1;
export const peers = {
  /** The internal id of a person or group on a service; made on first sight. A new title or email is kept. */
  ensure(channel: string, kind: 'person' | 'group', ext: string, title = '', email: string | null = null): number {
    const row = db.prepare('SELECT * FROM peers WHERE channel = ? AND ext = ?').get(channel, ext) as PeerRow | undefined;
    if (row) {
      if ((title && title !== row.title) || (email && email !== row.email)) db.prepare('UPDATE peers SET title = ?, email = ? WHERE id = ?').run(title || row.title, email ?? row.email, row.id);
      return row.id;
    }
    const id = nextExt('peers');
    db.prepare('INSERT INTO peers (id, channel, kind, ext, title, email, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, channel, kind, ext, title.slice(0, 120), email, now());
    return id;
  },
  get: (id: number) => db.prepare('SELECT * FROM peers WHERE id = ?').get(id) as PeerRow | undefined,
  byExt: (channel: string, ext: string) => db.prepare('SELECT * FROM peers WHERE channel = ? AND ext = ?').get(channel, ext) as PeerRow | undefined,
};
export const peerMsgs = {
  /** The internal id of a message on a service; made on first sight. */
  ensure(ext: string, thread: string | null = null): number {
    const row = db.prepare('SELECT id FROM peer_msgs WHERE ext = ?').get(ext) as { id: number } | undefined;
    if (row) { if (thread) db.prepare('UPDATE peer_msgs SET thread = COALESCE(thread, ?) WHERE id = ?').run(thread, row.id); return row.id; }
    const id = nextExt('peer_msgs');
    db.prepare('INSERT INTO peer_msgs (id, ext, thread, created_at) VALUES (?, ?, ?, ?)').run(id, ext, thread, now());
    return id;
  },
  get: (id: number) => db.prepare('SELECT * FROM peer_msgs WHERE id = ?').get(id) as { id: number; ext: string; thread: string | null } | undefined,
  /** The bot's latest message in a thread, if it wrote there: what a reply in that thread answers. */
  botMessageInThread: (botId: number, thread: string) =>
    (db.prepare(`SELECT pm.id FROM peer_msgs pm JOIN messages m ON m.msg_id = pm.id AND m.bot_id = ? WHERE pm.thread = ? AND m.who = 'bot' ORDER BY pm.id DESC LIMIT 1`).get(botId, thread) as { id: number } | undefined)?.id,
  purge: () => db.prepare('DELETE FROM peer_msgs WHERE created_at < ?').run(now() - MESSAGE_KEEP_MS),
};

export interface PageRow { token: string; bot_id: number; title: string; entry: string; created_at: number; expires_at: number }
export const pages = {
  newToken: () => crypto.randomBytes(16).toString('base64url'),
  create(token: string, botId: number, title: string, entry: string): PageRow {
    db.prepare('INSERT INTO pages (token, bot_id, title, entry, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(token, botId, title, entry, now(), now() + config.pageTtlMs);
    return pages.get(token)!;
  },
  /** A republished page keeps its address and gets a fresh 30 days. */
  renew(token: string, title: string, entry: string): PageRow {
    db.prepare('UPDATE pages SET title = ?, entry = ?, expires_at = ? WHERE token = ?').run(title, entry, now() + config.pageTtlMs, token);
    return pages.get(token)!;
  },
  /** Live pages only. */
  get: (token: string) => db.prepare('SELECT * FROM pages WHERE token = ? AND expires_at > ?').get(token, now()) as PageRow | undefined,
  forBot: (botId: number) => db.prepare('SELECT * FROM pages WHERE bot_id = ? AND expires_at > ? ORDER BY created_at').all(botId, now()) as PageRow[],
  remove: (token: string) => db.prepare('DELETE FROM pages WHERE token = ?').run(token),
  expired: () => db.prepare('SELECT * FROM pages WHERE expires_at <= ?').all(now()) as PageRow[],
};

export interface UsageRow {
  id: number; bot_id: number; role: string; task_id: number | null; model: string; input: number; cache_write: number; cache_read: number; output: number; cost: number; at: number;
  run_id: string | null; chat_id: number | null; trigger: string | null; ok: number | null; duration_ms: number | null; calls: number | null;
  cache_write_5m: number | null; web_searches: number | null; exact: number | null;
}
export type UsageSum = { bot_id: number; model: string; input: number; cache_write: number; cache_read: number; output: number; cost: number };
export const usage = {
  add(r: Omit<UsageRow, 'id' | 'at'>) {
    db.prepare(`INSERT INTO usage (bot_id, role, task_id, model, input, cache_write, cache_read, output, cost, run_id, chat_id, trigger, ok, duration_ms, calls, cache_write_5m, web_searches, exact, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.bot_id, r.role, r.task_id, r.model, r.input, r.cache_write, r.cache_read, r.output, r.cost, r.run_id, r.chat_id, r.trigger, r.ok, r.duration_ms, r.calls, r.cache_write_5m, r.web_searches, r.exact, now());
  },
  /** Totals per bot and model for runs recorded in (from, to]. */
  between: (from: number, to: number) => db.prepare(`SELECT bot_id, model, SUM(input) AS input, SUM(cache_write) AS cache_write, SUM(cache_read) AS cache_read, SUM(output) AS output, SUM(cost) AS cost
    FROM usage WHERE at > ? AND at <= ? GROUP BY bot_id, model`).all(from, to) as UsageSum[],
  costBetween: (from: number, to: number) => Number((db.prepare('SELECT COALESCE(SUM(cost), 0) AS c FROM usage WHERE at > ? AND at <= ?').get(from, to) as { c: number }).c),
  purge: () => db.prepare('DELETE FROM usage WHERE at < ?').run(now() - 90 * 86400_000),
};

export interface QuotaRow { at: number; week_pct: number; week_resets: number; session_pct: number | null; session_resets: number | null; scoped: string }
export const quota = {
  add: (r: QuotaRow) => db.prepare('INSERT OR REPLACE INTO quota (at, week_pct, week_resets, session_pct, session_resets, scoped) VALUES (?, ?, ?, ?, ?, ?)')
    .run(r.at, r.week_pct, r.week_resets, r.session_pct, r.session_resets, r.scoped),
  latest: () => db.prepare('SELECT * FROM quota ORDER BY at DESC LIMIT 1').get() as QuotaRow | undefined,
  since: (from: number) => db.prepare('SELECT * FROM quota WHERE at >= ? ORDER BY at').all(from) as QuotaRow[],
  purge: () => db.prepare('DELETE FROM quota WHERE at < ?').run(now() - 30 * 86400_000),
};
export const usageWatch = {
  last: () => Number((db.prepare('SELECT COALESCE(MAX(at), 0) AS at FROM usage_watch').get() as { at: number }).at),
  mark: () => db.transaction(() => { db.exec('DELETE FROM usage_watch'); db.prepare('INSERT INTO usage_watch (at) VALUES (?)').run(now()); })(),
};
