// Proves the gate for what comes through a bridge (channel.ts): the same rules
// as for Telegram. A stranger on the other service gets no answer and the
// owner is asked once; an allowed member is answered in their chat; a space
// is heard only once the owner said so; only listed members' reactions on
// the bot's own messages count; the owner's buttons cannot be tapped there.
// Also proves the transport: a reply becomes a command the bridge polls, and
// its result gives the message an internal id.
//   docker exec -e DATA_DIR=/tmp/cbot-test cbot-core node /app/test/channel.mjs
// Nothing is sent anywhere: the Telegram side is a bot with a recording
// network, the bridge side is this script polling the command queue.
import { Bot } from 'grammy';
import { bots, channels, chats, db, groupLog, messages, peers, requests } from '../dist/db.js';
import { wire } from '../dist/telegram.js';
import { config } from '../dist/config.js';
import * as agent from '../dist/agent.js';
import { handleEvent, pollCommands, commandResult, admits } from '../dist/channel.js';

let failed = false;
const row = bots.ensureMain();
const calls = [];
const bot = new Bot('1:test', { botInfo: { id: 1, is_bot: true, first_name: row.name, username: 'test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } });
bot.api.config.use(async (_prev, method, payload) => { calls.push(`${method}→${payload.chat_id ?? ''}`); return { ok: true, result: { message_id: 1, date: 0, chat: { id: payload.chat_id ?? 0, type: 'private' } } }; });
wire(row, bot);
const token = channels.create(row.id, 'gchat');
const ch = channels.auth(token);
channels.seen(row.id, 'gchat', { ext: 'users/me', name: 'Test' });

const STRANGER = { ext: 'users/111', name: 'Sam', email: 'sam@example.com' };
const MEMBER = { ext: 'users/222', name: 'Pat', email: 'pat@example.com' };
const DM = (who) => ({ kind: 'person', ext: `spaces/dm-${who.ext.slice(6)}`, title: '' });
const SPACE = { kind: 'group', ext: 'spaces/AAA', title: 'Sales' };
let n = 1;
const message = (from, conv, text, extra = {}) => ({ kind: 'message', conv, from, msg: { ext: `${conv.ext}/messages/${n++}` }, text, ...extra });

/** Feed one event; `expect` is what the owner's Telegram should get, plus what the bridge should be told. */
async function run(label, ev, expect) {
  calls.length = 0;
  const handled = handleEvent(row, ch, ev);
  const queued = await pollCommands(row.id, 'gchat', AbortSignal.timeout(150));
  // play the bridge: every send is posted at once, with the id the service would give it
  for (const c of queued) if (c.op === 'send') commandResult(row.id, 'gchat', { id: c.id, ok: true, msg: `${c.conv.ext}/messages/sent-${n++}`, thread: `${c.conv.ext}/threads/t1` });
  await handled;
  // a turn that started here fails without a box ("Something broke…"): that message is the test machine's, not the gate's
  const got = [...calls, ...queued.filter((c) => !/^Something broke/.test(c.text ?? '')).map((c) => `bridge:${c.op}→${c.conv.ext}`)].join(',') || 'silent';
  const ok = got === expect;
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label.padEnd(56)} ${got}`);
  return queued;
}
const O = config.ownerId;

await run('stranger: DM → owner is asked once', message(STRANGER, DM(STRANGER), 'hello'), `sendMessage→${O}`);
await run('stranger: DM again → silent', message(STRANGER, DM(STRANGER), 'anyone?'), 'silent');
await run('stranger: taps an Approve button → silent', { kind: 'button', conv: DM(STRANGER), from: STRANGER, data: 'ap:x:y' }, 'silent');
await run('bot added to a space → owner is asked', { kind: 'added', conv: SPACE, by: STRANGER }, `sendMessage→${O}`);
await run('message in that space before the owner answered → silent', message(STRANGER, SPACE, '@Test do it', { mentionsMe: true }), 'silent');

const strangerId = peers.byExt('gchat', STRANGER.ext).id;
const memberId = peers.ensure('gchat', 'person', MEMBER.ext, MEMBER.name, MEMBER.email);
if (!(strangerId >= 2 ** 40 && memberId > strangerId)) { failed = true; console.log('FAIL internal ids are not allocated above EXT_BASE'); }
console.log(await agent.allowMember(row.id, memberId, 'Pat'));
await run('member: /new in their chat → answered through the bridge', message(MEMBER, DM(MEMBER), '/new'), `bridge:send→${MEMBER.ext}`);
// the bridge reported the message it posted: core mapped it to an internal id and remembers the text
const sent = db.prepare(`SELECT msg_id, text FROM messages WHERE bot_id = ? AND chat_id = ? AND who = 'bot'`).get(row.id, memberId);
if (!sent || sent.msg_id < 2 ** 40 || !/fresh conversation/.test(sent.text)) { failed = true; console.log('FAIL the sent message was not recorded under an internal id'); }
await run('member: plain text → a turn is batched, nothing sent yet', message(MEMBER, DM(MEMBER), 'how are we doing?'), 'silent');
if (!db.prepare(`SELECT 1 FROM messages WHERE bot_id = ? AND chat_id = ? AND who = 'human'`).get(row.id, memberId)) { failed = true; console.log('FAIL the member\'s message was not recorded'); }
await run('member: taps an owner button (tm) → silent', { kind: 'button', conv: DM(MEMBER), from: MEMBER, data: 'tm:x:y' }, 'silent');

// what the bridge asks before it fetches a message's files
const admit = (label, got, want) => { if (got !== want) failed = true; console.log(`${got === want ? 'ok  ' : 'FAIL'} ${label}`); };
admit('files: a stranger\'s DM → not fetched', admits(row, ch, DM(STRANGER), STRANGER), false);
admit('files: a member\'s DM → fetched', admits(row, ch, DM(MEMBER), MEMBER), true);
admit('files: a space nobody allowed → not fetched', admits(row, ch, SPACE, MEMBER), false);
admit('files: someone core never saw → not fetched', admits(row, ch, { kind: 'person', ext: 'spaces/dm-9' }, { ext: 'users/999', email: 'x@example.com' }), false);
chats.add(row.id, peers.byExt('gchat', SPACE.ext).id, 'group', 'Sales', false);
admit('files: a listened space → fetched', admits(row, ch, SPACE, STRANGER), true);

const spaceId = peers.byExt('gchat', SPACE.ext).id;
const before = groupLog.countUnseen(row.id, spaceId);
await run('listened space: stranger talks → heard, not answered', message(STRANGER, SPACE, 'lunch?'), 'silent');
await run('listened space: stranger tags the bot → heard only', message(STRANGER, SPACE, '@Test do it', { mentionsMe: true }), 'silent');
await run('listened space: stranger taps a button → silent', { kind: 'button', conv: SPACE, from: STRANGER, data: 'op:x:0' }, 'silent');
if (groupLog.countUnseen(row.id, spaceId) !== before + 2) { failed = true; console.log('FAIL space messages were not logged'); }
messages.put(row.id, spaceId, 2 ** 40 + 777, 'bot', 'my message');
db.prepare('INSERT OR IGNORE INTO peer_msgs (id, ext, created_at) VALUES (?, ?, ?)').run(2 ** 40 + 777, 'spaces/AAA/messages/bot-1', Date.now());
messages.put(row.id, spaceId, 2 ** 40 + 778, 'human', 'someone else');
db.prepare('INSERT OR IGNORE INTO peer_msgs (id, ext, created_at) VALUES (?, ?, ?)').run(2 ** 40 + 778, 'spaces/AAA/messages/human-1', Date.now());
// the bot's message carries buttons: a reaction that counts stands in for a tap, so the choice is closed (the turn it starts is drained at once)
const choice = requests.create(row.id, null, 'choice', { question: 'ok?', options: ['Yes', 'No'], inline: true }, spaceId);
requests.setMessage(choice.id, 2 ** 40 + 777);
const choiceOpen = () => requests.get(choice.id).status === 'pending';
await run('space: stranger reacts to the bot\'s message → ignored', { kind: 'reaction', conv: SPACE, from: STRANGER, msg: { ext: 'spaces/AAA/messages/bot-1' }, emoji: '👍' }, 'silent');
await run('space: member reacts to someone else\'s message → ignored', { kind: 'reaction', conv: SPACE, from: MEMBER, msg: { ext: 'spaces/AAA/messages/human-1' }, emoji: '👍' }, 'silent');
if (!choiceOpen()) { failed = true; console.log('FAIL an ignored reaction reached the session'); }
await handleEvent(row, ch, { kind: 'reaction', conv: SPACE, from: MEMBER, msg: { ext: 'spaces/AAA/messages/bot-1' }, emoji: '👍' });
if (choiceOpen()) { failed = true; console.log('FAIL a member\'s reaction on the bot\'s message did not reach the session'); }
else console.log('ok   space: member reacts to the bot\'s message → the session is told');

console.log(await agent.revoke(row.id, spaceId));
// revoking closes the open choice there (its buttons go) and tells the bridge to stop listening
await run('revoked space: the bridge is told to stop listening', { kind: 'message', conv: SPACE, from: STRANGER, msg: { ext: 'x/1' }, text: 'lunch?' }, `bridge:markup→${SPACE.ext},bridge:unsubscribe→${SPACE.ext}`);
if (groupLog.countUnseen(row.id, spaceId) !== before + 2) { failed = true; console.log('FAIL a revoked space was still logged'); }
console.log(await agent.revoke(row.id, memberId));
await run('revoked member: DM → silent', message(MEMBER, DM(MEMBER), 'hello?'), 'silent');
admit('files: a revoked member\'s DM → not fetched', admits(row, ch, DM(MEMBER), MEMBER), false);
admit('files: a revoked space → not fetched', admits(row, ch, SPACE, MEMBER), false);

console.log(failed ? '\nFAILED' : '\nThrough a bridge the bot listens to the owner\'s team only; only the owner grants and revokes.');
process.exit(failed ? 1 : 0);
