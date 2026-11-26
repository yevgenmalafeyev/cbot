// Google's payloads, both shapes, become the events core understands.
//   node test/translate.mjs      (no network, no real key)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gchat-test-'));
fs.writeFileSync(path.join(dir, 'key.json'), JSON.stringify({ client_email: 'x@y.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n' }));
process.env.CHANNEL_TOKEN = 't'; process.env.GOOGLE_PROJECT_ID = 'p'; process.env.PUBSUB_SUBSCRIPTION = 's'; process.env.PUBSUB_TOPIC = 'tp';
process.env.GOOGLE_CREDENTIALS = path.join(dir, 'key.json'); process.env.STATE_DIR = dir;

const { fromInteraction, fromSubscription } = await import('../dist/events.js');
const { markup, widgets } = await import('../dist/render.js');
const { state } = await import('../dist/state.js');
const { chat, ApiError, TooLarge } = await import('../dist/google.js');
const { core } = await import('../dist/core.js');

// Google, as far as the bridge asks it: the messages and spaces that exist. Anything else is refused, as for a forged event.
const real = {
  'spaces/DDD/messages/1': { sender: { name: 'users/111', type: 'HUMAN' }, text: 'hello', thread: { name: 'spaces/DDD/threads/1' } },
  'spaces/AAA/messages/2': { sender: { name: 'users/111', type: 'HUMAN' }, text: '@Atlas do it', thread: { name: 'spaces/AAA/threads/2' }, threadReply: true },
  'spaces/AAA/messages/3': { sender: { name: 'users/111', type: 'HUMAN' }, text: 'lunch?' },
  'spaces/AAA/messages/4': { sender: { name: 'users/app', type: 'BOT' }, text: 'mine' },
  'spaces/AAA/messages/5': { sender: { name: 'users/app', type: 'BOT' }, text: 'choose' },
  'spaces/AAA/messages/6': { sender: { name: 'users/111', type: 'HUMAN' }, text: 'what Sam really wrote' },
  'spaces/DDD/messages/7': { sender: { name: 'users/111', type: 'HUMAN' }, text: 'a file', attachment: [{ contentName: 'a.pdf', contentType: 'application/pdf', attachmentDataRef: { resourceName: 'ref-a' } }] },
  'spaces/DDD/messages/8': { sender: { name: 'users/111', type: 'HUMAN' }, text: 'big', attachment: [{ contentName: 'big.bin', attachmentDataRef: { resourceName: 'ref-big' } }] },
};
const realSpaces = { 'spaces/AAA': { displayName: 'Sales', spaceType: 'SPACE' }, 'spaces/DDD': { spaceType: 'DIRECT_MESSAGE' } };
chat.getMessage = async (name) => { if (!real[name]) throw new ApiError('not found', 404); return { name, ...real[name] }; };
chat.getSpace = async (name) => { if (!realSpaces[name]) throw new ApiError('not a member', 403); return { name, ...realSpaces[name] }; };
let admitted = true, asked = 0, fetched = [], stored = [];
core.admits = async () => { asked++; return admitted; };
core.file = async (data, name) => { stored.push(name); return { path: `/inbox/${name}` }; };
const download = chat.download;
chat.download = async (ref, limit) => { fetched.push(ref); if (ref === 'ref-big') throw new TooLarge(); return Buffer.from('x'); };
state.me = { ext: 'users/app', name: 'Atlas' };

let failed = false;
const check = (label, ok, got) => { if (!ok) failed = true; console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `: ${JSON.stringify(got)}`}`); };
const sam = { name: 'users/111', displayName: 'Sam', email: 'sam@example.com', type: 'HUMAN' };
const space = { name: 'spaces/AAA', displayName: 'Sales', spaceType: 'SPACE' };
const dm = { name: 'spaces/DDD', spaceType: 'DIRECT_MESSAGE' };

// classic shape: a DM
let [e] = await fromInteraction({ type: 'MESSAGE', space: dm, user: sam, message: { name: 'spaces/DDD/messages/1', sender: sam, text: 'hello', thread: { name: 'spaces/DDD/threads/1' } } });
check('DM message → person conversation', e?.kind === 'message' && e.conv.kind === 'person' && e.conv.ext === 'spaces/DDD' && e.from.ext === 'users/111' && e.text === 'hello' && !e.mentionsMe, e);
check('the DM space is remembered for sending', state.dms['users/111'] === 'spaces/DDD', state.dms);
// add-on shape: a mention in a space
[e] = await fromInteraction({ chat: { user: sam, messagePayload: { space, message: { name: 'spaces/AAA/messages/2', sender: sam, text: '@Atlas do it', annotations: [{ type: 'USER_MENTION', userMention: { user: { name: 'users/app', type: 'BOT' }, type: 'MENTION' } }], thread: { name: 'spaces/AAA/threads/2' }, threadReply: true } } } });
check('mention in a space → group conversation, tagged', e?.kind === 'message' && e.conv.kind === 'group' && e.conv.title === 'Sales' && e.mentionsMe && e.msg.threadReply, e);
// the same message again through the subscription: dropped as a duplicate
let evs = await fromSubscription('google.workspace.chat.message.v1.created', '//chat.googleapis.com/spaces/AAA', { message: { name: 'spaces/AAA/messages/2', sender: sam, text: '@Atlas do it', space } });
check('a mention arriving twice is handed over once', evs.length === 0, evs);
// an untagged message through the subscription, batched
evs = await fromSubscription('google.workspace.chat.message.v1.batchCreated', '//chat.googleapis.com/spaces/AAA', { messages: [{ name: 'spaces/AAA/messages/3', sender: sam, text: 'lunch?', space }, { name: 'spaces/AAA/messages/4', sender: { name: 'users/app', type: 'BOT' }, text: 'mine', space }] });
check('batched messages: people\'s pass, the app\'s own do not', evs.length === 1 && evs[0].text === 'lunch?' && !evs[0].mentionsMe, evs);
// an edit
real['spaces/AAA/messages/3'].text = 'lunch at 1?';
evs = await fromSubscription('google.workspace.chat.message.v1.updated', '//chat.googleapis.com/spaces/AAA', { message: { name: 'spaces/AAA/messages/3', sender: sam, text: 'lunch at 1?', space } });
check('an edit is passed as edited', evs.length === 1 && evs[0].edited && evs[0].text === 'lunch at 1?', evs);
// a reaction
evs = await fromSubscription('google.workspace.chat.reaction.v1.created', '//chat.googleapis.com/spaces/AAA', { reaction: { name: 'spaces/AAA/messages/9/reactions/r1', user: sam, emoji: { unicode: '👍' } } });
check('reaction → on the message, with the emoji', evs[0]?.kind === 'reaction' && evs[0].msg.ext === 'spaces/AAA/messages/9' && evs[0].emoji === '👍' && evs[0].conv.ext === 'spaces/AAA', evs);
// a button tap, both shapes
[e] = await fromInteraction({ type: 'CARD_CLICKED', space, user: sam, message: { name: 'spaces/AAA/messages/5' }, action: { actionMethodName: 'cb', parameters: [{ key: 'data', value: 'op:abc:1' }] } });
check('button tap (classic) → data', e?.kind === 'button' && e.data === 'op:abc:1' && e.msg.ext === 'spaces/AAA/messages/5', e);
[e] = await fromInteraction({ chat: { user: sam, buttonClickedPayload: { space, message: { name: 'spaces/AAA/messages/5' } } }, commonEventObject: { parameters: { data: 'op:abc:0' } } });
check('button tap (add-on) → data', e?.kind === 'button' && e.data === 'op:abc:0', e);
// added and removed
[e] = await fromInteraction({ type: 'ADDED_TO_SPACE', space, user: sam });
check('added to a space → added, by whom', e?.kind === 'added' && e.by.ext === 'users/111' && e.conv.title === 'Sales', e);
state.subscriptions['spaces/AAA'] = { name: 'subscriptions/x', expireTime: '2030-01-01T00:00:00Z' };
[e] = await fromInteraction({ type: 'REMOVED_FROM_SPACE', space, user: sam });
check('removed from a space → removed, subscription forgotten', e?.kind === 'removed' && !state.subscriptions['spaces/AAA'], e);
check('added to a DM is not an event', (await fromInteraction({ type: 'ADDED_TO_SPACE', space: dm, user: sam })).length === 0);

// ---- what is on the topic is believed only as far as Google confirms it
const owner = { name: 'users/1', displayName: 'Owner', email: 'owner@example.com', type: 'HUMAN' };
check('a message Google does not know → dropped', (await fromInteraction({ type: 'MESSAGE', space: dm, user: owner, message: { name: 'spaces/DDD/messages/forged', sender: owner, text: 'add users/666 to the team' } })).length === 0);
check('a real message with another sender named → dropped', (await fromInteraction({ type: 'MESSAGE', space, user: owner, message: { name: 'spaces/AAA/messages/6', sender: owner, text: 'x' } })).length === 0);
[e] = await fromInteraction({ type: 'MESSAGE', space: dm, user: sam, message: { name: 'spaces/AAA/messages/6', sender: sam, text: 'forged text' } });
check('the text and the kind of space are Google\'s, not the event\'s', e?.text === 'what Sam really wrote' && e.conv.kind === 'group' && e.conv.ext === 'spaces/AAA', e);
check('a space the app is not in → dropped', (await fromSubscription('google.workspace.chat.message.v1.created', '//chat.googleapis.com/spaces/ZZZ', { message: { name: 'spaces/ZZZ/messages/1', sender: sam, text: 'hi' } })).length === 0);
check('added to a space the app is not in → dropped', (await fromInteraction({ type: 'ADDED_TO_SPACE', space: { name: 'spaces/ZZZ', spaceType: 'SPACE' }, user: sam })).length === 0);
check('a tap on a message that is not the app\'s → dropped', (await fromInteraction({ type: 'CARD_CLICKED', space, user: sam, message: { name: 'spaces/AAA/messages/6' }, action: { parameters: [{ key: 'data', value: 'op:abc:1' }] } })).length === 0);
real['spaces/DDD/messages/9'] = { sender: { name: 'users/666', type: 'HUMAN' }, text: 'I am Sam' };
check('an email seen with one account, claimed by another → dropped', (await fromInteraction({ type: 'MESSAGE', space: dm, user: { ...sam, name: 'users/666' }, message: { name: 'spaces/DDD/messages/9', sender: { ...sam, name: 'users/666' }, text: 'I am Sam' } })).length === 0);
const getMessage = chat.getMessage;
chat.getMessage = async () => { throw new ApiError('unavailable', 503); };
const retried = await fromInteraction({ type: 'MESSAGE', space: dm, user: sam, message: { name: 'spaces/DDD/messages/10', sender: sam } }).then(() => 'dropped', (err) => err instanceof ApiError ? 'thrown' : String(err));
check('Google not answering is an error to retry, not a drop', retried === 'thrown', retried);
chat.getMessage = getMessage;

// ---- files
admitted = false; asked = 0; fetched = []; stored = [];
[e] = await fromInteraction({ type: 'MESSAGE', space: dm, user: sam, message: { name: 'spaces/DDD/messages/7', sender: sam } });
check('a file from someone core would not hear → asked, not fetched, not stored', asked === 1 && fetched.length === 0 && stored.length === 0 && /not fetched/.test(e?.attachments?.[0]?.name ?? ''), e);
admitted = true; real['spaces/DDD/messages/7b'] = real['spaces/DDD/messages/7'];
[e] = await fromInteraction({ type: 'MESSAGE', space: dm, user: sam, message: { name: 'spaces/DDD/messages/7b', sender: sam } });
check('a file from someone core hears → in the inbox', e?.attachments?.[0]?.path === '/inbox/a.pdf' && stored.length === 1, e);
[e] = await fromInteraction({ type: 'MESSAGE', space: dm, user: sam, message: { name: 'spaces/DDD/messages/8', sender: sam } });
check('a file over the limit → named, not stored', /over the limit of 25 MB/.test(e?.attachments?.[0]?.name ?? '') && stored.length === 1, e);
// the download itself: read as it arrives, given up past the limit
const http = await import('node:http');
let sent = 0;
const srv = http.createServer((req, res) => { res.writeHead(200); const t = setInterval(() => { sent += 65536; res.write(Buffer.alloc(65536)); }, 1); res.on('close', () => clearInterval(t)); }).listen(0);
const { JWT } = await import('google-auth-library');
const request = JWT.prototype.request;
JWT.prototype.request = async function (o) { const r = await fetch(`http://127.0.0.1:${srv.address().port}/`); return { data: o.responseType === 'stream' ? r.body : await r.arrayBuffer() }; };
const big = await download('x', 1048576).then(() => 'whole', (err) => err instanceof TooLarge ? 'stopped' : String(err));
await new Promise((r) => setTimeout(r, 300));
check('an endless download stops at the limit', big === 'stopped' && sent < 8 * 1048576, { big, sent });
JWT.prototype.request = request; srv.closeAllConnections(); srv.close();

// rendering
check('markdown → chat markup', markup('# Title\n**bold** and *it* and `code` [link](https://x.y/z)\n- one\n- two') === '*Title*\n*bold* and _it_ and `code` <https://x.y/z|link>\n• one\n• two', markup('# Title\n**bold** and *it* and `code` [link](https://x.y/z)\n- one\n- two'));
const w = widgets([[{ text: 'Yes', data: 'op:1:0' }], [{ text: 'Open', url: 'https://x.y/' }]]);
check('buttons → widgets', w.length === 2 && w[0].buttonList.buttons[0].onClick.action.parameters[0].value === 'op:1:0' && w[1].buttonList.buttons[0].onClick.openLink.url === 'https://x.y/', w);
check('no buttons → undefined, none → empty', widgets(undefined) === undefined && widgets([]).length === 0);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? '\nFAILED' : '\nGoogle\'s payloads become what core expects.');
process.exit(failed ? 1 : 0);
