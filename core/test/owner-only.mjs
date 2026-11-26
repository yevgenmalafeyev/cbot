// Proves who a bot listens to: the owner, the people and groups the owner
// allowed, and nobody else; and that only the owner can allow or revoke.
//   docker exec -e DATA_DIR=/tmp/cbot-test cbot-core node /app/test/owner-only.mjs
// Builds the main bot with the production handlers on an empty database and a
// network that only records what the bot would send, then feeds it updates
// from a stranger, from the owner, from an allowed member and from groups.
// Nothing is sent to Telegram and no Claude session is started.
import { Bot } from 'grammy';
import { bots, chats, db, groupLog, messages, tasks } from '../dist/db.js';
import { wire } from '../dist/telegram.js';
import { config } from '../dist/config.js';
import * as agent from '../dist/agent.js';

const STRANGER = 999000111, MEMBER = 999000222, GROUP = -100123, GROUP2 = -100456, ME = 1;
let failed = false;
let n = 1000;
const user = (id) => ({ id, is_bot: false, first_name: `u${id}` });
const chatOf = (from, chatType, chatId) => chatType === 'private' ? { id: from, type: 'private', first_name: 'x' } : { id: chatId ?? GROUP, type: 'group', title: 'g' };
const msg = (from, chatType, text, extra = {}) => ({
  update_id: n++,
  message: {
    message_id: n++, date: Math.floor(Date.now() / 1000), text,
    from: user(from), chat: chatOf(from, chatType, extra.chatId),
    ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}),
    ...(extra.mention ? { entities: [{ type: 'mention', offset: text.indexOf('@test_bot'), length: '@test_bot'.length }] } : {}),
  },
});
const tap = (from, data, chatType = 'private') => ({
  update_id: n++,
  callback_query: { id: String(n++), from: user(from), chat_instance: '1', data,
    message: { message_id: 1, date: 0, chat: chatOf(from, chatType) } },
});
const reaction = (from, chatId, msgId) => ({
  update_id: n++,
  message_reaction: { chat: { id: chatId, type: 'group', title: 'g' }, message_id: msgId, user: user(from), date: 0,
    old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] },
});
const added = (by, chatId) => ({
  update_id: n++,
  my_chat_member: { chat: { id: chatId, type: 'group', title: 'g2' }, from: user(by), date: 0,
    old_chat_member: { user: user(ME), status: 'left' }, new_chat_member: { user: user(ME), status: 'member' } },
});

const row = bots.ensureMain();
const calls = [];
const bot = new Bot('1:test', { botInfo: { id: ME, is_bot: true, first_name: row.name, username: 'test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } });
bot.api.config.use(async (_prev, method, payload) => { calls.push(`${method}→${payload.chat_id ?? ''}`); return { ok: true, result: { message_id: 1, date: 0, chat: { id: payload.chat_id ?? 0, type: 'private' } } }; });
wire(row, bot);
const run = async (label, update, expect) => {
  calls.length = 0;
  await bot.handleUpdate(update);
  const got = calls.join(',') || 'silent';
  const ok = typeof expect === 'string' ? got === expect : expect(got);
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label.padEnd(52)} ${got}`);
};
const O = config.ownerId;
await run('stranger: /start in private chat → owner is asked once', msg(STRANGER, 'private', '/start'), `sendMessage→${O}`);
await run('stranger: /help, again', msg(STRANGER, 'private', '/help'), 'silent');
await run('stranger: /secrets', msg(STRANGER, 'private', '/secrets'), 'silent');
await run('stranger: plain text', msg(STRANGER, 'private', 'do something'), 'silent');
await run('stranger: taps an Approve button', tap(STRANGER, 'ap:doesnotexist:y'), 'silent');
await run('owner inside an unknown group → asked once', msg(O, 'group', '/help'), `sendMessage→${O}`);
await run('owner inside that group, again', msg(O, 'group', 'hello'), 'silent');
await run('bot added to a group by a stranger → owner is asked', added(STRANGER, GROUP2), `sendMessage→${O}`);
await run('owner: /help in private chat', msg(O, 'private', '/help'), `sendMessage→${O}`);
await run('owner: /revoke of nobody', msg(O, 'private', '/revoke 5'), `sendMessage→${O}`);

console.log(await agent.allowMember(row.id, MEMBER, 'Pat'));
await run('member: /start in their chat → answered', msg(MEMBER, 'private', '/start'), `sendMessage→${MEMBER}`);
await run('member: /screen → owner only', msg(MEMBER, 'private', '/screen'), `sendMessage→${MEMBER}`);
await run('member: /allow someone → owner only', msg(MEMBER, 'private', `/allow ${STRANGER}`), `sendMessage→${MEMBER}`);
if (chats.get(row.id, STRANGER)) { failed = true; console.log('FAIL the member could allow a stranger'); }
await run('member: taps an owner button (tm) → refused', tap(MEMBER, 'tm:doesnotexist:y'), 'answerCallbackQuery→');
console.log(await agent.revoke(row.id, MEMBER));
await run('revoked member: /start → silent', msg(MEMBER, 'private', '/start'), 'silent');

chats.add(row.id, GROUP, 'group', 'g', false);
const before = groupLog.countUnseen(row.id, GROUP);
await run('listened group: stranger talks → heard, not answered', msg(STRANGER, 'group', 'lunch?'), 'silent');
await run('listened group: stranger tags the bot → heard only', msg(STRANGER, 'group', '@test_bot do it', { mention: true }), 'silent');
await run('listened group: stranger taps a button → refused', tap(STRANGER, 'op:x:0', 'group'), 'answerCallbackQuery→');
if (groupLog.countUnseen(row.id, GROUP) !== before + 2) { failed = true; console.log('FAIL group messages were not logged'); }
// reactions in the group: only the owner's or a member's, only on the bot's own message, reach the session (as an event)
chats.add(row.id, MEMBER, 'member', 'Pat');
messages.put(row.id, GROUP, 77, 'bot', 'my message');
messages.put(row.id, GROUP, 78, 'human', 'someone else');
const eventsNow = () => db.prepare('SELECT COUNT(*) AS n FROM events WHERE bot_id = ? AND chat_id = ?').get(row.id, GROUP).n;
const e0 = eventsNow();
await run('group: stranger reacts to the bot\'s message → ignored', reaction(STRANGER, GROUP, 77), 'silent');
await run('group: member reacts to someone else\'s message → ignored', reaction(MEMBER, GROUP, 78), 'silent');
if (eventsNow() !== e0) { failed = true; console.log('FAIL an ignored reaction reached the session'); }
// a turn of the group's session starts at once: the typing indicator in the group shows it
await run('group: member reacts to the bot\'s message → a turn starts', reaction(MEMBER, GROUP, 77), `sendChatAction→${GROUP}`);
// a task started in the group may write there, but not in another group; a member's task may write in none
const tool = async (label, chatId, to, expect) => {
  calls.length = 0;
  const t = tasks.create(row.id, 't', 'b', 'sonnet', false, false, chatId);
  const r = await agent.toolCall({ botId: row.id, role: 'task', taskId: t.id, chatId: null }, 'group_send', { chat_id: to, text: 'hi' });
  const ok = expect === !!r.result;
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label.padEnd(52)} ${r.result ?? r.error} ${calls.join(',')}`);
};
chats.add(row.id, GROUP2, 'group', 'g2', false);
await tool('task from the group: group_send there → sent', GROUP, GROUP, true);
await tool('task from the group: group_send elsewhere → refused', GROUP, GROUP2, false);
await tool('member\'s task: group_send → refused', MEMBER, GROUP, false);
chats.remove(row.id, GROUP2);
chats.remove(row.id, MEMBER);
await run('owner: /revoke the group', msg(O, 'private', `/revoke ${GROUP}`), `sendMessage→${O}`);
await run('revoked group: stranger talks → silent', msg(STRANGER, 'group', 'lunch?'), 'silent');
if (groupLog.countUnseen(row.id, GROUP) !== before + 2) { failed = true; console.log('FAIL a revoked group was still logged'); }

console.log(failed ? '\nFAILED' : '\nThe bot listens to the owner and the owner\'s team only; only the owner grants and revokes.');
process.exit(failed ? 1 : 0);
