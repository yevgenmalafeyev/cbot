// What the bridge has to remember between restarts: the subscription it holds
// on each space it listens in, the DM space of each person who wrote, and
// the app's own identity. One small JSON file.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

export interface State {
  subscriptions: Record<string, { name: string; expireTime: string }>;   // space -> subscription
  dms: Record<string, string>;                                           // users/123 -> spaces/XYZ
  emails: Record<string, string>;                                        // email -> users/123, the first account seen with it
  me?: { ext: string; name: string };
}

const file = path.join(config.stateDir, 'state.json');
export const state: State = { subscriptions: {}, dms: {}, emails: {} };

export function load(): void {
  try { Object.assign(state, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* first start */ }
  state.subscriptions ??= {};
  state.dms ??= {};
  state.emails ??= {};
}

export function save(): void {
  fs.mkdirSync(config.stateDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}
