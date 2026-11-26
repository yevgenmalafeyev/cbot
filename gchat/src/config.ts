import fs from 'node:fs';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

export const config = {
  /** core's internal listener, on the compose network */
  coreUrl: (process.env.CORE_URL || 'http://core:8791').replace(/\/$/, ''),
  /** made by the owner with /channel add gchat in the bot's Telegram chat */
  channelToken: required('CHANNEL_TOKEN'),
  /** the service account's JSON key (Cloud console > IAM > Service accounts > Keys) */
  credentialsFile: process.env.GOOGLE_CREDENTIALS || '/secrets/credentials.json',
  projectId: required('GOOGLE_PROJECT_ID'),
  /** the pull subscription the Chat app's events and the space subscriptions arrive on, and its topic */
  subscription: required('PUBSUB_SUBSCRIPTION'),
  topic: required('PUBSUB_TOPIC'),
  stateDir: process.env.STATE_DIR || '/data',
  /** what a space subscription delivers; reactions and edits need the same admin-approved scope as messages */
  eventTypes: (process.env.EVENT_TYPES || 'google.workspace.chat.message.v1.created,google.workspace.chat.message.v1.updated,google.workspace.chat.reaction.v1.created')
    .split(',').map((s) => s.trim()).filter(Boolean),
  /** attachments above this are not fetched; the model is told */
  fileLimit: 25 * 1024 * 1024,
  /** Every event is checked against the Chat API before core hears of it: what arrives on the topic is believed only as far as Google confirms it. VERIFY_EVENTS=0 turns that off */
  verify: process.env.VERIFY_EVENTS !== '0',
};

export interface ServiceAccount { client_email: string; private_key: string; project_id?: string }
export const credentials: ServiceAccount = JSON.parse(fs.readFileSync(config.credentialsFile, 'utf8'));
if (!credentials.client_email || !credentials.private_key) throw new Error(`${config.credentialsFile} is not a service account key`);
