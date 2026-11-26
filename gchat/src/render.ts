// What the model writes is Markdown; Google Chat has its own markup.
import type { Button } from './core.js';

/** The subset of Markdown models actually write -> Chat markup. */
export function markup(md: string): string {
  const stash: string[] = [];
  const keep = (s: string) => `\u0000${stash.push(s) - 1}\u0000`;
  let s = md.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code) => keep('```\n' + code.replace(/\n$/, '') + '\n```'));
  s = s.replace(/`([^`\n]+)`/g, (_m, code) => keep('`' + code + '`'));
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, t, u) => keep(`<${u}|${t}>`));
  // Markdown italics with single asterisks become underscores first: Chat's bold is a single asterisk
  s = s.replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,!?:;]|$)/gm, '$1_$2_');
  s = s.replace(/^#{1,6}\s+(.+)$/gm, '*$1*');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
  s = s.replace(/~~([^~\n]+)~~/g, '~$1~');
  s = s.replace(/^(\s*)[-*]\s+/gm, '$1• ');
  s = s.replace(/\u0000(\d+)\u0000/g, (_m, i) => stash[Number(i)]);
  // <users/all> notifies the whole space; nothing the model writes should do that
  return s.replace(/<users\/all>/gi, '@all');
}

/** Rows of buttons under a text message. A tap calls back with its data; a link opens in the browser. */
export function widgets(buttons: Button[][] | undefined): any[] | undefined {
  if (!buttons) return undefined;
  return buttons.filter((row) => row.length).map((row) => ({
    buttonList: {
      buttons: row.map((b) => ({
        text: b.text.slice(0, 60),
        onClick: b.url ? { openLink: { url: b.url } } : { action: { function: 'cb', parameters: [{ key: 'data', value: b.data ?? '' }] } },
      })),
    },
  }));
}
