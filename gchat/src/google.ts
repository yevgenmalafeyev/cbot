// Google's side: the Chat API (messages, spaces, media) and the Workspace
// Events API (subscriptions to everything said in a space), both as the
// app itself, with the service account.
//
// Two clients: `bot` has the chat.bot scope, which every Chat app has by
// itself and which covers sending, editing, DMs and what the app was told
// directly. `app` adds the read scope a Workspace admin must approve once;
// it is what lets the bot hear a space without being tagged.
import { JWT } from 'google-auth-library';
import { credentials } from './config.js';

const CHAT = 'https://chat.googleapis.com/v1';
const EVENTS = 'https://workspaceevents.googleapis.com/v1';
export const SCOPE_BOT = 'https://www.googleapis.com/auth/chat.bot';
export const SCOPE_READ = 'https://www.googleapis.com/auth/chat.app.messages.readonly';

const client = (scopes: string[]) => new JWT({ email: credentials.client_email, key: credentials.private_key, scopes });
const bot = client([SCOPE_BOT]);
const app = client([SCOPE_BOT, SCOPE_READ]);

export class ApiError extends Error { constructor(msg: string, public status: number) { super(msg); } }
export class TooLarge extends Error {}

async function call<T = any>(c: JWT, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, data?: unknown, params?: Record<string, string | undefined>, responseType?: 'stream'): Promise<T> {
  try {
    const r = await c.request<T>({ url, method, data, params, responseType, timeout: 60_000 });
    return r.data;
  } catch (e: any) {
    const status = Number(e.response?.status ?? 0);
    const msg = e.response?.data?.error?.message || e.message || 'request failed';
    throw new ApiError(`${method} ${url.replace(CHAT, '').replace(EVENTS, '')}: ${msg}`, status);
  }
}

export interface User { name: string; displayName?: string; email?: string; type?: 'HUMAN' | 'BOT' }
export interface Space { name: string; displayName?: string; type?: string; spaceType?: 'SPACE' | 'GROUP_CHAT' | 'DIRECT_MESSAGE' }
export interface Attachment { name?: string; contentName?: string; contentType?: string; source?: string; attachmentDataRef?: { resourceName?: string }; driveDataRef?: { driveFileId?: string } }
export interface Message {
  name: string; sender?: User; text?: string; argumentText?: string; createTime?: string; lastUpdateTime?: string;
  thread?: { name: string }; threadReply?: boolean; space?: Space;
  annotations?: { type?: string; userMention?: { user?: User; type?: string } }[];
  attachment?: Attachment[];
  quotedMessageMetadata?: { name?: string };
}

export const chat = {
  /** replyThread: the thread to answer in; without one the message starts its own */
  createMessage: (space: string, body: Record<string, unknown>, replyThread?: string): Promise<Message> =>
    call(bot, 'POST', `${CHAT}/${space}/messages`, replyThread ? { ...body, thread: { name: replyThread } } : body,
      replyThread ? { messageReplyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' } : undefined),
  patchMessage: (name: string, body: Record<string, unknown>, updateMask: string): Promise<Message> =>
    call(bot, 'PATCH', `${CHAT}/${name}`, body, { updateMask }),
  deleteMessage: (name: string) => call(bot, 'DELETE', `${CHAT}/${name}`),
  /** The app's own messages and those that tagged it come with chat.bot; anything else needs the approved read scope. */
  getMessage: (name: string): Promise<Message> => call<Message>(app, 'GET', `${CHAT}/${name}`).catch(() => call<Message>(bot, 'GET', `${CHAT}/${name}`)),
  getSpace: (name: string): Promise<Space> => call(bot, 'GET', `${CHAT}/${name}`),
  /** The DM space between the app and a person, once the person has opened one. */
  findDm: (user: string): Promise<Space> => call(bot, 'GET', `${CHAT}/spaces:findDirectMessage`, undefined, { name: user }),
  leave: (space: string) => call(bot, 'DELETE', `${CHAT}/${space}/members/app`),
  /** An uploaded file, read as it arrives and given up (TooLarge) once it passes the limit: never more than the limit is held in memory. */
  download: async (resourceName: string, limit: number): Promise<Buffer> => {
    const body = await call<AsyncIterable<Uint8Array>>(bot, 'GET', `${CHAT}/media/${resourceName}`, undefined, { alt: 'media' }, 'stream');
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of body) {   // leaving the loop cancels the download
      size += part.length;
      if (size > limit) throw new TooLarge();
      parts.push(part);
    }
    return Buffer.concat(parts);
  },
};

export interface Subscription { name: string; targetResource: string; eventTypes: string[]; expireTime?: string; state?: string }
interface Operation { name: string; done?: boolean; error?: { message: string }; response?: any }

/** The Events API answers with an operation; most finish within a second. */
async function finished(op: Operation): Promise<any> {
  for (let i = 0; !op.done && i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    op = await call<Operation>(app, 'GET', `${EVENTS}/${op.name}`);
  }
  if (op.error) throw new ApiError(op.error.message, 0);
  if (!op.done) throw new ApiError('the operation did not finish', 0);
  return op.response;
}

export const events = {
  async create(space: string, eventTypes: string[], topic: string): Promise<Subscription> {
    const op = await call<Operation>(app, 'POST', `${EVENTS}/subscriptions`, {
      targetResource: `//chat.googleapis.com/${space}`, eventTypes,
      notificationEndpoint: { pubsubTopic: topic }, payloadOptions: { includeResource: true },
    });
    return finished(op);
  },
  async list(space: string, eventType: string): Promise<Subscription[]> {
    const r = await call<{ subscriptions?: Subscription[] }>(app, 'GET', `${EVENTS}/subscriptions`, undefined,
      { filter: `event_types:"${eventType}" AND target_resource="//chat.googleapis.com/${space}"` });
    return r.subscriptions ?? [];
  },
  get: (name: string): Promise<Subscription> => call(app, 'GET', `${EVENTS}/${name}`),
  /** ttl 0 asks for the longest Google allows */
  renew: async (name: string): Promise<Subscription> => finished(await call<Operation>(app, 'PATCH', `${EVENTS}/${name}`, { ttl: '0s' }, { updateMask: 'ttl' })),
  reactivate: async (name: string): Promise<Subscription> => finished(await call<Operation>(app, 'POST', `${EVENTS}/${name}:reactivate`, {})),
  delete: (name: string) => call(app, 'DELETE', `${EVENTS}/${name}`),
};
