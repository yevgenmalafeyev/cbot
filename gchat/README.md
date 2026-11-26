# cbot-gchat (the Google Chat bridge)

A bridge between one [cbot](..) bot and Google Chat. The bot stays what it
is: born and managed in Telegram, with its tasks, screen, mail, schedules and
memory in core. Through this bridge it also talks with people in a Google
Workspace: in DMs and in the spaces the owner lets it listen in, under the
same rules as on Telegram (the owner is asked once about every newcomer and
every space, and only the owner grants or revokes).

One bridge per bot. The code is the same for all; each bot runs its own
container with its own Google Cloud project, key, Pub/Sub subscription and
channel token (see `docker-compose.yml`).

## How it works

```
Google Chat ──Pub/Sub──▶ bridge ──events──▶ core (channel.ts)
                          ▲                     │
                          └──commands (poll)────┘
```

- Google pushes the Chat app's interaction events (a DM, a mention, a button
  tap, being added to or removed from a space) and, for each space the bot
  listens in, a Workspace Events subscription with every message and reaction
  into one Pub/Sub topic. The bridge pulls it: no public port.
- Every event becomes one of five core knows (message, reaction, button,
  added, removed) and is posted to core's internal listener with the channel
  token. Files are fetched from Google and put into the bot's inbox through
  core first; voice messages are transcribed there. Core is asked beforehand
  whether it will hear the message at all, so nothing of a stranger's is
  fetched or stored, and a download is given up at 25 MB.
- What arrives on the topic is believed only as far as Google confirms it:
  the bridge asks the Chat API, with its own key, for every message and
  space an event names, and takes the author, the text and the kind of space
  from the answer. An event about a message Google does not show the app is
  dropped (the log says "dropped: …"). Only a person's name and email come
  with the event alone, and an email stays with the first account seen with
  it. `VERIFY_EVENTS=0` in the bot's env file turns the check off.
- Core queues commands (send, edit, delete, leave, subscribe, unsubscribe);
  the bridge long-polls them, carries them out with the Chat API and reports
  the message ids back, so core's threads, quotes and reactions line up.
- Space subscriptions are created when the owner says "listen", renewed
  before they expire, and deleted on revoke. They need a read scope that a
  Workspace admin approves once per bot (step 7 below); until then the bot
  hears only messages that tag it, as a Telegram bot with privacy mode on.

The bridge holds the service account key and the channel token and nothing
else: no bot state, no secrets, no memory. Core stays the only place that
decides who the bot listens to.

## What differs from Telegram

- A reply quotes the message it answers and stays in the main view, as in
  Telegram. Only when the answered message is itself inside a thread does the
  reply go into that thread (Google allows the quote nowhere else).
- The bot cannot react with an emoji; a 👍-only turn sends nothing (in a space)
  or a bare 👍 reply (in a DM). `group_react` reports that it is not available.
- Files the bot sends arrive as download links (24 h); spoken replies are a
  Telegram feature of the owner's chat.
- Reactions reach the bot in listened spaces; in DMs they do not (there is no
  subscription on a DM).
- Owner-only things (approvals, secrets, screen, mail, schedules, fleet) stay
  in the owner's Telegram chat, exactly as for team members on Telegram.

## Setting a bot up on Google Chat

Once per organisation: decide which Google Group (or up to five people) may
see the bots, and which admin account will approve the read scope (a super
admin, or one with the Google Workspace Marketplace admin privilege).

Then, per bot. Each Chat app needs its own Cloud project; after the first bot
this takes about twenty minutes. Steps 2 to 4 with `gcloud` (no billing
account is needed):

```sh
P=cbot-<slug>-<org>; SA=<slug>-bridge
gcloud projects create $P --name="cbot <Name>" --organization=$(gcloud organizations list --format='value(name)')
gcloud config set project $P
gcloud services enable chat.googleapis.com pubsub.googleapis.com workspaceevents.googleapis.com appsmarket-component.googleapis.com
gcloud iam service-accounts create $SA --display-name="<Name> bridge"
gcloud iam service-accounts keys create ~/Downloads/<slug>.credentials.json --iam-account=$SA@$P.iam.gserviceaccount.com
gcloud pubsub topics create cbot
gcloud pubsub subscriptions create cbot --topic=cbot --expiration-period=never
gcloud pubsub topics add-iam-policy-binding cbot --member=serviceAccount:chat-api-push@system.gserviceaccount.com --role=roles/pubsub.publisher
gcloud pubsub subscriptions add-iam-policy-binding cbot --member=serviceAccount:$SA@$P.iam.gserviceaccount.com --role=roles/pubsub.subscriber
```

The console-only parts of steps 2 and 3 remain: the OAuth consent screen
(*Internal*) and the Marketplace-compatible OAuth client on the service
account.

1. **Create the bot** in Telegram as usual (ask the main bot), and configure
   it there. Give it its picture: send the bot a photo with the caption
   `/avatar`. That is also what Google Chat will show (it is served at
   `https://<cbot public host>/avatar/<slug>.jpg`).
2. **Cloud project.** In the Google Cloud console, create a project in your
   organisation. Enable the *Google Chat API*, *Cloud Pub/Sub API*, *Google
   Workspace Events API* and *Google Workspace Marketplace SDK*. Under *APIs &
   Services > OAuth consent screen* choose *Internal* and fill in the name.
3. **Service account.** *IAM & Admin > Service accounts > Create*. Then
   *Keys > Add key > JSON*; save the file as
   `/opt/cbot/gchat/<slug>.credentials.json` on the host, mode 600 and owned
   by uid 1000 (the bridge runs as the image's `node` user; `chown 1000` the
   key and `/opt/cbot/data/gchat/<slug>`). The account id must be 6 to 30
   characters, e.g. `mybot-bridge`. In the
   service account's *Advanced settings*, click *Create Google Workspace
   Marketplace-compatible OAuth client*.
4. **Pub/Sub.** Create a topic `cbot` and a pull subscription `cbot` on it.
   On the topic, grant `chat-api-push@system.gserviceaccount.com` the
   *Pub/Sub Publisher* role. On the subscription, grant your service account
   the *Pub/Sub Subscriber* role.
5. **Chat API configuration** (*APIs & Services > Google Chat API >
   Configuration*): app name (25 characters at most), avatar URL from step 1,
   description (40 at most); *Enable interactive features*; *Join spaces and
   group conversations* on; clear *Build this Chat app as a Google Workspace
   add-on*; connection *Cloud Pub/Sub* with the topic
   `projects/<project>/topics/cbot`; *Visibility*: the group or people from
   above. Save.
6. **Marketplace SDK app configuration** (*Google Workspace Marketplace SDK >
   App Configuration*): visibility *Private*, installation *Individual +
   admin install*, integration *Chat app*, OAuth scope
   `https://www.googleapis.com/auth/chat.app.messages.readonly`, developer
   info. Save, fill the minimal *Store listing*, and publish (it stays
   private to your organisation).
7. **Admin approval.** In the Admin console: *Apps > Google Workspace
   Marketplace apps > Install app*, find the app, *Admin install* for
   everyone, accept the scopes. This is the one-time approval that lets the
   bot hear untagged messages in spaces.
8. **Channel token.** In the bot's Telegram chat send `/channel add gchat` and
   copy the token into `/opt/cbot/gchat/<slug>.env` (see `.env.example`),
   with the project id and the Pub/Sub names.
9. **Run the bridge.** Add a service for the bot in `docker-compose.yml`
   (copy the `mybot` block) and `docker compose up -d --build <slug>`. The log
   says `connected to core as "<bot>"`.
10. **Use it.** People in the group from step 5 can find the bot in Chat and
    write to it; the owner gets the knock in Telegram. Add the bot to a space;
    the owner is asked and taps "Listen"; the bridge subscribes to the space.

`/channel` in the bot's Telegram chat shows whether the bridge is connected.

## Deploying

The bridge lives on the same host as cbot, beside it:

```sh
cd /opt/cbot/src/gchat && docker compose up -d --build
```

Per-bot files on the host: `/opt/cbot/gchat/<slug>.env`,
`/opt/cbot/gchat/<slug>.credentials.json`, state in
`/opt/cbot/data/gchat/<slug>/state.json` (subscriptions, DM spaces and which
account each email was first seen with; losing it is harmless, the bridge
adopts or recreates its subscriptions).

Logs: `docker logs -f cbot-gchat-<slug>`.

## Tests

`node test/translate.mjs` feeds recorded Google payloads of both shapes
through the translation and checks what core would receive, with a stand-in
for the Chat API: forged events are dropped, a stranger's file is not
fetched, a download stops at the limit. It needs no network and no real key.
