// Proves the guards that do not rest on a prompt: mail_send takes text only; who the bot listens to widens
// only by the owner's own words or tap; a team chat's work gets the owner's mail and secrets only after /trust;
// a secret is typed without asking only for the bot it was entered for.
//   docker exec -e DATA_DIR=/tmp/cbot-test cbot-core node /app/test/guards.mjs
import { Bot } from 'grammy';
const { bots, chats, db, messages, requests, secrets, tasks } = await import('../dist/db.js');
const { wire } = await import('../dist/telegram.js');
const { config } = await import('../dist/config.js');
const agent = await import('../dist/agent.js');
let failed = false;
const check = (label, ok, note = '') => { if (!ok) failed = true; console.log(`${ok ? 'ok  ' : 'FAIL'} ${label} ${note}`); };
const row = bots.ensureMain();
const sent = [];
const bot = new Bot('1:test', { botInfo: { id: 1, is_bot: true, first_name: 'Main', username: 'test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } });
bot.api.config.use(async (_p, method, payload) => { sent.push(`${method}:${String(payload.text ?? '').slice(0, 60)}`); return { ok: true, result: { message_id: sent.length, date: 0, chat: { id: payload.chat_id ?? 0, type: 'private' } } }; });
wire(row, bot);
const O = config.ownerId, GROUP = -100777, STRANGER = 555000111;
const front = { botId: row.id, role: 'front', taskId: null, chatId: O };

// --- 3: mail_send refuses anything but text (needs an account row to get that far: none, so the type check must come first or the account error)
let r = await agent.toolCall({ botId: row.id, role: 'task', taskId: tasks.create(row.id, 't', 'b', 'sonnet', false).id, chatId: null }, 'mail_send', { account: 'x', to: 'a@b.c', subject: 's', body: { path: '/proc/self/environ' } });
check('mail_send with an object body is refused', !!r.error, r.error);

// --- 2: team_add_member with an id the owner never wrote → a card, no access
r = await agent.toolCall(front, 'team_add_member', { name: 'Mallory', user_id: STRANGER });
check('team_add_member, id not written by the owner → card, not allowed', !chats.get(row.id, STRANGER) && requests.pending().some((q) => q.kind === 'approval'), JSON.stringify(r).slice(0, 80));
const card = requests.pending().find((q) => q.kind === 'approval');
await agent.handleButton('ap', card.id, 'y');
check('...and the owner\'s tap allows them', chats.get(row.id, STRANGER)?.kind === 'member');
check('a new member starts without the owner\'s data', chats.get(row.id, STRANGER)?.owner_data === 0);
chats.remove(row.id, STRANGER);
messages.put(row.id, O, 9001, 'human', `please add ${STRANGER} as Pat`);
r = await agent.toolCall(front, 'team_add_member', { name: 'Pat', user_id: STRANGER });
check('team_add_member, id the owner typed → allowed at once', chats.get(row.id, STRANGER)?.kind === 'member');
messages.put(row.id, O, 9002, 'human', 'add 15550001119 please');
r = await agent.toolCall(front, 'team_add_member', { name: 'X', user_id: 5550001 });
check('an id that is only part of a longer number does not count', !chats.get(row.id, 5550001));

// --- 2: opening a group needs a tap; closing does not
chats.add(row.id, GROUP, 'group', 'g', false);
r = await agent.toolCall(front, 'team_group', { chat_id: GROUP, anyone_may_ask: true });
check('team_group open → card, still closed', chats.get(row.id, GROUP).open === 0);
chats.setOpen(row.id, GROUP, true);
r = await agent.toolCall(front, 'team_group', { chat_id: GROUP, anyone_may_ask: false });
check('team_group close → at once', chats.get(row.id, GROUP).open === 0);


// --- 4: a task from a team chat: no mail, no secrets, until /trust
secrets.set('CRM_PASSWORD', 'v', 'd', null);
const gt = tasks.create(row.id, 't', 'b', 'sonnet', true, false, GROUP);
const gctx = { botId: row.id, role: 'task', taskId: gt.id, chatId: null };
for (const [tool, args] of [['mail_search', { account: 'x', query: '' }], ['list_secrets', {}], ['type_secret', { name: 'CRM_PASSWORD' }], ['request_secret', { name: 'NEW_ONE', description: '' }], ['http_request', { url: 'https://example.com', headers: { a: '{{secret:CRM_PASSWORD}}' } }]]) {
  r = await agent.toolCall(gctx, tool, args);
  check(`group task: ${tool} → refused`, /may not use the owner/.test(r.error ?? ''), (r.error ?? JSON.stringify(r)).slice(0, 50));
}
console.log('   ', agent.trust(row.id, GROUP, true));
r = await agent.toolCall(gctx, 'list_secrets', {});
check('after /trust: list_secrets works for the group task', /CRM_PASSWORD/.test(String(r.result)));

// --- 1: a secret the bot was never given → a card, nothing typed; the bot that asked for it has it
const ot = tasks.create(row.id, 't', 'b', 'sonnet', true);
const before = requests.pending().length;
r = await agent.toolCall({ botId: row.id, role: 'task', taskId: ot.id, chatId: null }, 'type_secret', { name: 'CRM_PASSWORD' });
check('type_secret of a secret not granted to this bot → waits for the owner', !!r.wait && requests.pending().length === before + 1, JSON.stringify(r).slice(0, 60));
agent.secretSubmitted(null, row.id, 'CRM_PASSWORD');
check('a secret the owner entered for the bot is granted to it', secrets.granted('CRM_PASSWORD', row.id) && !secrets.granted('CRM_PASSWORD', row.id + 1));

// --- 5: a task a mail started works in that mailbox only, and types no secret without a tap
db.prepare(`INSERT INTO mail_accounts (bot_id, kind, address, creds_enc, created_at) VALUES (?, 'imap', ?, x'00', 0)`).run(row.id, 'bot@bots.example');
db.prepare(`INSERT INTO mail_accounts (bot_id, kind, address, creds_enc, created_at) VALUES (?, 'gmail', ?, x'00', 0)`).run(row.id, 'owner@example.com');
const accId = db.prepare(`SELECT id FROM mail_accounts WHERE address = 'bot@bots.example'`).get().id;
const wid = db.prepare(`INSERT INTO mail_watches (bot_id, account_id, title, query, instructions, model, created_at) VALUES (?, ?, 'Own mailbox', '', 'x', 'sonnet', 0)`).run(row.id, accId).lastInsertRowid;
const mt = tasks.create(row.id, 't', 'b', 'sonnet', true, true, undefined, null, `watch:${wid}`);
const mctx = { botId: row.id, role: 'task', taskId: mt.id, chatId: null };
r = await agent.toolCall(mctx, 'mail_search', { account: 'owner@example.com', query: '' });
check('mail-started task: another mailbox → refused', /that mailbox only/.test(r.error ?? ''), JSON.stringify(r).slice(0, 80));
r = await agent.toolCall(mctx, 'mail_send', { to: 'a@b.c', subject: 's', body: 'b' });
check('mail-started task: its own mailbox is the default', !!r.wait && /bot@bots.example/.test(JSON.stringify(requests.pending().at(-1))), JSON.stringify(r).slice(0, 80));
const n5 = requests.pending().length;
r = await agent.toolCall(mctx, 'type_secret', { name: 'CRM_PASSWORD' });
check('mail-started task in the bot\'s own mailbox: a granted secret still waits for the owner', !!r.wait && requests.pending().length === n5 + 1, JSON.stringify(r).slice(0, 80));
console.log(failed ? '\nFAILED' : '\nall passed');
process.exit(failed ? 1 : 0);
