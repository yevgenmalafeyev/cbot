// HTTP requests made by core on a task's behalf, so that stored secrets can go
// into headers, bodies and URLs without the agent ever seeing a value. Each
// secret is bound to one host; the owner approves the binding once (or sets
// it when the secret is requested), and from then on calls to that host fill
// the secret in. Core sits on the private network, which the box cannot
// reach, so only public hosts over https are allowed.
import dns from 'node:dns/promises';
import net from 'node:net';
import { secrets, tasks, TaskRow } from './db.js';
import { RunContext } from './claude.js';
import { createApproval } from './agent.js';

type Reply = { result: unknown } | { wait: string } | { error: string };

const PLACEHOLDER = /\{\{\s*secret:([A-Z][A-Z0-9_]{1,63})\s*\}\}/g;
const MAX_BODY = 1_000_000;
const TIMEOUT_MS = 60_000;

/** Addresses the box is walled off from; core must not become a way to them. */
function privateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return privateAddress(v6.slice(7));
  return v6 === '::1' || v6 === '::' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

/** The secret belongs to this host: the same name, or a subdomain of it. */
export const hostMatches = (bound: string, host: string) => host === bound || host.endsWith(`.${bound}`);

export async function httpTool(ctx: RunContext, bot: { id: number }, task: TaskRow | undefined, tool: string, a: any): Promise<Reply | undefined> {
  if (tool !== 'http_request') return undefined;
  if (ctx.role !== 'task' || !task) return { error: 'Only a task can make requests.' };

  let url: URL;
  try { url = new URL(String(a.url)); } catch { return { error: 'url must be a complete URL.' }; }
  if (url.protocol !== 'https:') return { error: 'Only https URLs are allowed.' };
  if (net.isIP(url.hostname)) return { error: 'Use a host name, not an IP address.' };
  const host = url.hostname.toLowerCase();
  if (url.username || url.password) return { error: 'Do not put credentials in the URL; use {{secret:NAME}} in a header.' };
  try {
    const found = await dns.lookup(host, { all: true });
    if (!found.length || found.some((r) => privateAddress(r.address))) return { error: `${host} is not a public host.` };
  } catch { return { error: `${host} does not resolve.` }; }

  const method = String(a.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(a.headers ?? {})) headers[String(k)] = String(v);
  const body = a.body === undefined || a.body === null ? undefined : typeof a.body === 'string' ? a.body : JSON.stringify(a.body);
  if (body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';

  // Every secret named in the request must exist and belong to this host.
  const named = new Set<string>();
  for (const s of [url.href, ...Object.values(headers), body ?? '']) for (const m of s.matchAll(PLACEHOLDER)) named.add(m[1]);
  const values = new Map<string, string>();
  for (const name of named) {
    const value = secrets.get(name);
    if (value === undefined) return { error: `No secret named ${name}. Use request_secret first.` };
    const bound = secrets.host(name);
    if (bound && !hostMatches(bound, host)) return { error: `${name} belongs to ${bound} and cannot be sent to ${host}.` };
    if (!bound) {
      // first use with an unbound secret: the owner says which host it belongs to, once
      const t = tasks.get(task.id)!;
      if (t.auto_approve) secrets.setHost(name, host);
      else return { wait: await createApproval(bot, task, `Use the secret ${name} with ${host}`,
        `From then on, tasks may send ${name} to ${host} in API calls (and never anywhere else). The value stays in the store; the agent never sees it.`,
        { kind: 'secret_bind', name, host }) };
    }
    values.set(name, value);
  }
  const fill = (s: string) => s.replace(PLACEHOLDER, (_m, n) => values.get(n) ?? '');
  const redact = (s: string) => { for (const [n, v] of values) if (v) s = s.split(v).join(`{{secret:${n}}}`); return s; };

  try {
    const res = await fetch(fill(url.href), {
      method, headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, fill(v)])),
      body: body === undefined ? undefined : fill(body), redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let text = await res.text();
    const cut = text.length > MAX_BODY;
    if (cut) text = text.slice(0, MAX_BODY);
    const keep = ['content-type', 'location', 'set-cookie', 'www-authenticate', 'retry-after'];
    const h = keep.filter((k) => res.headers.get(k)).map((k) => `${k}: ${redact(res.headers.get(k)!)}`).join('\n');
    return { result: `HTTP ${res.status} ${res.statusText}\n${h}\n\n${redact(text)}${cut ? `\n\n[cut at ${MAX_BODY} characters]` : ''}` };
  } catch (e: any) {
    return { error: redact(`Request failed: ${e.cause?.message ?? e.message}`) };
  }
}

/** Runs after the owner approved binding a secret to a host; the task then repeats its call. */
export function execBind(exec: { name: string; host: string }): string {
  if (secrets.get(exec.name) === undefined) throw new Error(`No secret named ${exec.name}.`);
  secrets.setHost(exec.name, exec.host);
  return `${exec.name} may be used with ${exec.host}.`;
}
