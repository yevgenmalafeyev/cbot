# cbot

Self-hosted personal assistant bots in Telegram, powered by Claude Code.

Each bot has its own Linux desktop with Chrome and works on it the way a
person would: it looks at the screen, clicks and types. You give it work in a
Telegram chat, it does the work in the background, and it comes back to you
when it needs a human: a captcha, a login code, a password, or your approval.

It runs on your own server, on your own Claude subscription, and answers to
exactly one Telegram account: yours.

## What it does

- **Tasks from chat.** Write or dictate what you need. The bot starts a
  background task, shows a live status line, and delivers a short result.
- **A real browser.** Logins persist in the bot's own Chrome profile, so it
  can work in sites that have no API.
- **Hands you the screen.** When only a person can get past something, you get
  a button that opens the bot's live desktop inside Telegram. You do the step,
  tap "I'm done, go on", and it continues.
- **Asks before it acts.** Spending money, sending anything in your name,
  posting publicly, deleting data and sending or trashing mail all wait for
  an Approve / Deny tap. What you set up in your own chat (a schedule, a mail
  watch, a change to a bot's instructions) applies at once.
- **Secrets it never sees.** Passwords are entered on a one-time private page,
  stored encrypted, and typed into login forms by the control plane itself;
  the agent's machine is never handed the value. For APIs, a task writes
  `{{secret:NAME}}` in an `http_request` and the control plane fills it in,
  for the one host that secret is bound to. A bot that registers somewhere
  makes its own strong password the same way, without seeing it.
- **Mail.** Gmail (API) and any IMAP/SMTP mailbox, any number per bot. A mail
  watch starts a task only when a matching message arrives. Disconnecting a
  Gmail account also revokes the bot's access at Google. With a
  [mailcow](https://mailcow.email) server of yours, every bot also gets its
  own mailbox (`MAILCOW_API_URL`, `MAILCOW_API_KEY`, `BOT_MAIL_DOMAIN`,
  `BOT_MAIL_HOST`), which it gives when it registers somewhere.
- **A team.** You can let other people talk to a bot in their own chats and
  have it listen in a group, where it remembers what is discussed and answers
  when it is tagged or clearly meant. Who a bot listens to is yours alone to
  decide (`/allow`, `/revoke`, `/team`); a stranger gets no answer and you are
  asked once. Work asked for by the team cannot touch your mailboxes or stored
  secrets until you send `/trust <id>` for that chat.
- **Google Chat.** A bot can also talk with your team in a Google Workspace
  through a bridge, one small container per bot ([`gchat/`](gchat/README.md);
  `core/src/channel.ts` is the door it uses). You are recognised there by
  `OWNER_EMAILS`.
- **Pages.** A bot can publish a report or a small site at an unguessable
  address (`publish_page`), good for 30 days.
- **Usage.** The Mini App shows what each bot and model used this week and
  how that compares with your subscription's limits.
- **Tap to answer.** Whenever a bot asks you something with a few likely
  answers, they come as buttons under its message; a tap is your reply.
- **A like is an answer.** React 👍 to a bot's message and it takes that as a
  yes, without a word back. When all it has to say is OK, it likes your
  message instead of writing. Reply to (quote) an earlier message and the bot
  knows which one you mean.
- **Schedules.** Recurring (cron) and one-off tasks. Scheduled and
  mail-triggered runs work out of sight and message you only when they have
  something for you.
- **A fleet.** Ask the main bot for another bot with its own role. Each gets
  its own Telegram identity, memory, Chrome profile and screen.
- **Voice and files.** Voice messages are transcribed (optional, Groq). Ask a
  bot to talk, or send `/voice`, and its replies come as voice messages with
  the text attached: in your language and accent with Azure Speech (its free
  tier is enough), or in English with Groq. Files go both ways.
- **Memory that stays useful.** Each bot keeps a short memory file with a size
  limit, consolidates it when it grows, and can search every task it ever ran
  (full-text, in SQLite). After a task, a cheap model reviews what happened
  and saves what should be remembered: facts into the memory file, recurring
  procedures into skill files the next task can load.
- **Does not block the queue.** A task that waits hours for your answer gives
  up its slot when other work is queued, and resumes with your answer. For
  approvals you can tap "approve this and the rest of this task". Scheduled
  and mail-triggered runs stop waiting after 12 hours; an unanswered approval
  counts as denied.
- **Writes plainly.** Everything a bot says to you follows Simplified
  Technical English: short active sentences, one idea each, plain words, every
  fact and hedge kept.

## How it is built

Two containers, on purpose:

| Path | What |
|---|---|
| `core/` | Control plane (TypeScript): Telegram, task queue, approvals, encrypted secret store, the public link gateway. Holds every credential. |
| `box/` | The bots' computer (Debian, XFCE, Chrome, Claude CLI). `boxd/` is the daemon core talks to, `mcp/` the tool server each Claude session gets, `bin/cbot-display` the per-bot virtual screens. |
| `deploy/` | Host firewall, nginx vhost, deployment notes, optional exit proxy. |
| `gchat/` | The optional Google Chat bridge: its own image and compose project, one container per bot that is on Google Chat. |

Agents are root inside the box and read the open web, so the box is treated
as hostile: the bot tokens, the secret store and its key live in `core`, which
the box can only reach through a narrow, per-session API. A host firewall
keeps the box off your private network.

### How a message becomes work

1. A Telegram message reaches `core`, which runs one turn of the bot's chat
   session (`claude -p --resume`) in the box. That session cannot run
   commands; it answers or calls `start_task`.
2. A task is a separate Claude session with a shell and, if asked for, the
   bot's screen. `core` turns its event stream into one live-edited status
   message and delivers its final reply as the result.
3. Tools that need the owner (`ask_user`, `request_help`, `request_secret`,
   `request_approval`) block that task only, until you answer, tap or submit.

Screens are Xvnc displays started on first use and stopped after 15 idle
minutes. The browser is driven by screenshots, mouse and keyboard only.

### Links

Screen and secret links open inside Telegram, in the bot's own window.

- `/a/<slug>` the bot's Mini App: what it is waiting for, its tasks, its
  screen. Every call is checked against Telegram's signed launch data: this
  bot, the owner, at most 24 h old.
- `/h/<token>` screen view (noVNC). Inside Telegram the launch data proves the
  owner. In a plain browser it is bound to the first one that opens it.
  Valid 24 h or until Done.
- `/s/<token>` one field for a secret; works once. Values are AES-256-GCM
  encrypted with `MASTER_KEY`, which exists only in `core`'s environment.
- `/d/<token>` download for files over Telegram's 50 MB limit.

## Requirements

- A Linux server with Docker; 4 GB RAM and 2-3 CPU cores for the two
  containers.
- A Claude subscription (the bots run on the Claude CLI, logged in once inside
  the box).
- A Telegram bot token from @BotFather and your own Telegram user ID.
- A domain with HTTPS pointing at a reverse proxy in front of `core`.

## Quick start

```sh
mkdir -p /opt/cbot/data/core /opt/cbot/data/home
git clone https://github.com/yevgenmalafeyev/cbot.git /opt/cbot/src
cp /opt/cbot/src/.env.example /opt/cbot/.env && chmod 600 /opt/cbot/.env   # fill it in
echo "BOXD_TOKEN=<same value as in .env>" > /opt/cbot/box.env && chmod 600 /opt/cbot/box.env
cd /opt/cbot/src && docker compose build && docker compose up -d
docker exec -it -u bot cbot-box claude     # then /login
```

Then set up the firewall and the reverse proxy as described in
[`deploy/DEPLOY.md`](deploy/DEPLOY.md), and write to your bot.

Main settings (`.env.example` has them all): `TELEGRAM_BOT_TOKEN`,
`OWNER_TG_ID`, `PUBLIC_URL`, `MASTER_KEY`, `BOXD_TOKEN`. Optional:
`GROQ_API_KEY` (voice), `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` (spoken
replies in many languages), `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (Gmail),
`TZ`, `FRONT_MODEL`, `TASK_MODEL`, and the tuning knobs `MEMORY_CHAR_LIMIT`,
`MEMORY_REVIEW`, `MEMORY_REVIEW_MODEL`, `UNATTENDED_ANSWER_HOURS`,
`PARK_AFTER_SECONDS`, `SPILL_CHARS`.

## Read this before you run it

This gives an AI agent a browser with your logins, your mailboxes and stored
passwords, and lets it read arbitrary web pages and email. That is the point,
and it is also the risk.

- A stored secret never leaves `core`: `core` types it on the bot's screen
  itself. A bot types without asking only the secrets you entered for it or
  it generated; another bot's secret needs your tap once. An agent hijacked
  by something it read can still see whatever is typed on its own screen, so
  this protects the secret store, not a secret that bot already uses.
- Sessions in the box are not isolated from each other, and a session's word
  that "the owner asked" proves nothing. Sending and trashing mail, deleting
  a bot and whatever widens who a bot listens to are done by `core` only
  after your tap, or when `core`'s own record of your messages shows you
  asked. Schedules, mail watches and a bot's instructions change at once from
  your chat: a hijacked session could change them too.
- A mail to a bot's own mailbox starts a task, and anybody can write there.
  That task works in that one mailbox only and types no stored secret
  without your tap, but it does read what the mail says.
- A screen-driven agent cannot be technically prevented from clicking "Send"
  on a web page; for actions in the browser, approvals are a rule the agent
  follows.
- Text the agent reads (pages, mail) can try to steer it. Everything third
  parties wrote that passes through `core` (mail bodies and headers, search
  snippets, earlier task results) reaches the model inside a fence with a
  one-time nonce, with invisible characters stripped and fake tags or control
  lines defanged, and the prompts say the fence means data. Text seen on the
  screen or fetched directly is not fenced, and the firewall limits what a
  steered agent can reach, but neither is a guarantee.
- The firewall in `deploy/firewall` is part of the design, not an extra.
  Without it the box can reach your host and your private network.
- There are no backups. Everything is under `/opt/cbot/data` on the host.
- System packages installed by a bot do not survive an image rebuild unless
  it recorded them in `/home/bot/.cbot/setup.sh` (it is told to).

Use accounts and a server you can afford to have misused, and start with
low-stakes work. The software is provided as is, without warranty; see
[LICENSE](LICENSE).

## Status

A personal project that runs one person's bots every day. It is shared as is:
there is no installer, the setup assumes you are comfortable with Docker,
nginx and iptables, and things may change without notice. Issues and pull
requests are welcome.

Not affiliated with Anthropic or Telegram.

## Licence

MIT.
