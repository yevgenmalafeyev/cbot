# html-report
Use for every page people will read that you publish with publish_page: a report, a match review, a digest, a comparison, a table, a list longer than a few lines. The result has to look finished, the way a designer would make it, on a phone and on a shared screen, in light and dark.

## Where the page is read
- On a phone inside Telegram (about 400 px wide) and in Google Chat on a laptop. So: one reading column, type never under 16 px, the summary alone fills the first screen, nothing scrolls sideways except a table inside its own scrolling box.
- The page is served as a plain file: write a complete document (doctype, lang, charset, viewport, title). Nothing wraps it.
- Core adds a fixed bar at the very bottom with the expiry date: keep the body's bottom padding at 4rem so the bar never covers the footer.
- The page runs sandboxed: no cookies, storage or logins; iframes of other sites do not load. Google Fonts and scripts from public CDNs work. Images go as files next to the page (publish the folder) or as data: URIs. Links to other sites get target="_blank" rel="noopener".
- The reader's system decides light or dark: every colour is a token in :root with its dark value in the prefers-color-scheme block, and no rule uses a literal colour.

## How to make one
1. Copy the template: `mkdir -p <your folder>/reports && cp /opt/cbot/skills/html-report/template.html <your folder>/reports/<yyyy-mm-dd>-<slug>.html`. Edit the copy. Do not write the CSS from memory and do not restyle it; replace the content, delete the sections you do not need, add sections in the same style. Several reports on one day get distinct slugs.
2. Set `lang` and write the page in the language the brief is in or asks for.
3. `<title>` and the `<h1>` name the page the way a document is named: a short noun phrase of two to four words that picks this page out among many ("Acme Lead Match", "Week 44 Inbox Digest"), not a category ("Report") and not a title with a colon or dash and an explanation after it.
4. The eyebrow line says who made it, what kind of page it is and the date. The lede is one sentence with the finding itself.
5. The summary comes first and is the only card on the page:
   - a verdict pill: `ok` (Full match, Done, Healthy), `warn` (Partial match, Needs a decision), `bad` (No match, Failed), `neutral` (Informational);
   - the score bar when there is a score, drawn to scale (`width:64%` for 64 of 100) with the scale written under it;
   - two to four figures that decide the matter, each with a short label, digits in `class="num"`;
   - "What to do": the reader's next steps as a numbered list only if they are in order; otherwise a plain list. Name the person, the date and the decision.
6. Detail sections follow in order of importance. For a match (full or partial): one table with a row per requirement (Requirement, What we have, Weight if weighted, Status as `ok`/`warn`/`bad`), then the gaps as their own list when there are more than two, then the facts of the item (`<dl>`), then quotes from the source with a link. Other reports: tables for things with the same fields, `<dl>` for one thing's facts, lists for everything else; a chart only when it says something a sentence cannot, as inline SVG with its text in the tokens' colours.
7. The footer says who prepared it and for whom, the time the data was read with the timezone, and the sources.
8. Check the file before publishing. With a screen, open it in Chrome once (`open_url` with `file://...`) at full width and at a narrow window, or trust the reading check: every tag closed, no example content left (names, numbers, links, the quote), `lang` and `<title>` set, no colour outside `:root`, every table inside `<div class="scroll">`, no `100vh`, no `min-width` wider than a phone.
9. Publish: `publish_page` with the file (or the folder when there are images), `title` = the page's name. Updating the same report later: pass the earlier link as `replace`.
10. The chat message that carries the link is not the report: its first line is the link, then two to four sentences with the verdict and what the reader must do.

## Design rules the template already follows; keep them when you add anything
- Type: IBM Plex Sans for text, IBM Plex Mono for numbers and codes, with real fallbacks. Headings balance; running text stays under 65 characters a line; uppercase labels get letter-spacing; digits line up (`.num`).
- Colour: the accent (teal) marks one thing at a time (links, the score). Status colours (`ok`, `warn`, `bad`) mean state and nothing else; never decorate with them. Neutrals have a slight cool bias; no pure grey.
- Layout: grids and `gap` for spacing, not margins on each element; cards only for the summary; borders and fills by role, not everywhere; `max-width: 100%` on images and SVG; a table never sits outside `.scroll` (a table with four or more columns scrolls sideways on a phone by design; keep cells short so three columns do).
- Structure means something: numbered items only for a sequence, a table only for rows with the same fields, a chart only to scale with labelled axes. No emoji as bullets or section markers, no icons for decoration, no hero image, no gradients, nothing centred for effect.
- Content: real data only; never a placeholder, "lorem ipsum" or an empty section. A figure the data does not support is left out, not estimated. Owner's private matters stay out of a page that goes to a team.
- Words: as in every message to the owner, one idea per sentence, active voice, plain words, the same word for the same thing. A heading that carries a finding states it ("Three of five requirements met"); a heading that only labels a section is a noun ("The tender").

## Pitfalls
- A page written from scratch instead of from the template comes out unstyled or styled in one theme only. Copy the file.
- `cp` into `/home/bot/bots/<slug>/published/` by hand does nothing; only publish_page creates a link.
- A result over a few sentences pasted into the chat instead of a page is hard to read on a phone and is cut by Telegram's message limit. Make the page, send the link.
- Dates: write them in words with the month ("14 Nov 2026"), not as digit groups that differ by country.
