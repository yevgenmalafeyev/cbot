// The door into core (core/src/channel.ts): events go in, commands come out
// by long poll, results go back, files go up to the bot's inbox.
import { config } from './config.js';

const auth = { authorization: `Bearer ${config.channelToken}` };

async function json<T = any>(method: string, path: string, body?: unknown, timeoutMs = 40_000): Promise<T> {
  const res = await fetch(config.coreUrl + path, {
    method, headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401) throw new Error('core does not know this CHANNEL_TOKEN (make one with /channel add gchat in the bot\'s Telegram chat)');
  if (!res.ok) throw new Error(`core ${path}: HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

export type Button = { text: string; data?: string; url?: string };
export interface Command {
  id: string; op: 'send' | 'edit' | 'markup' | 'delete' | 'leave' | 'subscribe' | 'unsubscribe';
  conv: { kind: 'person' | 'group'; ext: string }; text?: string; buttons?: Button[][]; replyTo?: string; replyThread?: string; msg?: string;
}
export interface Result { id: string; ok: boolean; msg?: string; thread?: string; error?: string }

export const core = {
  hello: (me?: { ext: string; name: string }) => json<{ bot: { id: number; slug: string; name: string } }>('POST', '/channel/hello', { me }),
  events: (events: unknown[]) => json('POST', '/channel/events', { events }, 120_000),
  /** Would a message from this person in this conversation get through? Asked before a message's files are fetched. */
  admits: (conv: unknown, from: unknown) => json<{ ok?: boolean }>('POST', '/channel/admits', { conv, from }).then((r) => r.ok === true),
  commands: () => json<{ commands: Command[] }>('GET', '/channel/commands'),
  results: (results: Result[]) => json('POST', '/channel/results', { results }),
  /** A file that came with a message: saved in the bot's inbox (path), or, for a voice message, transcribed (text). */
  async file(data: Buffer, name: string, voice: boolean): Promise<{ path?: string; text?: string; error?: string }> {
    const res = await fetch(`${config.coreUrl}/channel/file?name=${encodeURIComponent(name)}${voice ? '&voice=1' : ''}`, {
      method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream' }, body: new Uint8Array(data), signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new Error(`core file: HTTP ${res.status}`);
    return res.json() as Promise<{ path?: string; text?: string; error?: string }>;
  },
};
