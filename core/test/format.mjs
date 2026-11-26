// What the model writes is laid out for a chat before it is rendered.
//   npm run build && DATA_DIR=$(mktemp -d) node test/format.mjs      (no network)
for (const [k, v] of Object.entries({ TELEGRAM_BOT_TOKEN: '0:x', OWNER_TG_ID: '1', PUBLIC_URL: 'https://x.y', MASTER_KEY: '0'.repeat(64), BOXD_TOKEN: 't' })) process.env[k] ??= v;
const { tidyLists, mdToHtml } = await import('../dist/telegram.js');

let failed = false;
const check = (label, got, want) => { const ok = got === want; if (!ok) failed = true; console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`}`); };

check('narrow no-break spaces around inline bullets count as spaces',
  tidyLists('Gaps:\u202f•\u202fa\u2009•\u2009b \u2003•\u2003c'),
  'Gaps:\n• a\n• b\n• c');
check('inline bullets get a line each',
  tidyLists('Gaps: • Billing — invoices • Reports — exports • Search'),
  'Gaps:\n• Billing — invoices\n• Reports — exports\n• Search');
check('a bullet line with more bullets in it is split',
  tidyLists('- one • two • three'), '- one\n• two\n• three');
check('one • in a sentence is left alone', tidyLists('Berlin • Munich are the options'), 'Berlin • Munich are the options');
check('proper lists are left alone', tidyLists('Intro:\n- a\n- b\n\n1. x\n2. y'), 'Intro:\n- a\n- b\n\n1. x\n2. y');
check('code blocks are left alone', tidyLists('```\na • b • c\n| x | y |\n|---|---|\n```'), '```\na • b • c\n| x | y |\n|---|---|\n```');
check('a table becomes a header and a line per row',
  tidyLists('Top:\n| Item | Count |\n|---|---:|\n| Apples | 65 |\n| Pears | 31 |\nEnd'),
  'Top:\n**Item · Count**\n• Apples — 65\n• Pears — 31\nEnd');
check('no-break spaces and other bullet glyphs count too',
  tidyLists('Gaps:\u00a0·\u00a0one ● two\u00a0• three'), 'Gaps:\n• one\n• two\n• three');
check('a glyph at the start of an item becomes the bullet', tidyLists('· a\n● b'), '• a\n• b');
check('numbered items run together get a line each',
  tidyLists('Steps: 1. open the page 2. log in 3. export'), 'Steps:\n1. open the page\n2. log in\n3. export');
check('a numbered line continues its own count', tidyLists('1. open 2. log in 3. export'), '1. open\n2. log in\n3. export');
check('numbers in a sentence are not items', tidyLists('Release notes, 27.10 — Python 3. Then version 2. Done'), 'Release notes, 27.10 — Python 3. Then version 2. Done');
check('two numbers that do not count up are not items', tidyLists('Use port 1. Then 3. Then 2.'), 'Use port 1. Then 3. Then 2.');
check('Telegram HTML gets the lines', mdToHtml('A: • x • y'), 'A:\n• x\n• y');

process.exit(failed ? 1 : 0);
