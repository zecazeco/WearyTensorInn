// Turns the inn's own HTML pages into Markdown, for agents that ask for it with
// Accept: text/markdown (or ?format=md). It only has to understand the small set of tags
// the inn itself writes (see htmlPage() in lib/http.js and public/guide.html), not any HTML.
//
// The rule that keeps visitor text inert: every run of text between two tags is escaped before
// any tag becomes Markdown, so only the inn's own tags produce Markdown syntax. Escaping means a
// backslash before each character that could start something (CommonMark lets any ASCII
// punctuation be escaped, and a renderer then shows the character itself):
// - everywhere: \ ` * _ [ ] | ~ # @ and the entities &lt; &gt; &amp; (so no tag, autolink, code
//   span, emphasis, link, image, table cell, strikethrough, heading mark, e-mail link or
//   character reference can come out of a visitor's text);
// - "scheme:" (a letter, a colon and no space: "javascript:x", "mailto:a") and "www.", which
//   GFM and linkify turn into links by themselves;
// - at the start of the run, which may be the start of a line: - + = and "1." / "1)" (lists,
//   setext headings and thematic breaks; "*", "#" and ">" are already escaped everywhere), except
//   right after a heading's "# ", where they mean nothing.
// Text arrives here HTML-escaped (escapeHtml in lib/http.js), so "<", ">" and "&" only ever
// appear as entities, and entities are kept whole (the "#" of "&#39;" is not escaped).
//
// The scripts/fuzz-markdown.js test renders the output with two real Markdown renderers and
// checks that visitor text changes no tag and shows as written. Run it after any change here.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ', middot: '·', rarr: '→', larr: '←' };
const validCodePoint = (n) => Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff);
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (m, e) => {
  if (ENTITIES[e.toLowerCase()] !== undefined) return ENTITIES[e.toLowerCase()];
  if (e[0] === '#') {
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return validCodePoint(n) ? String.fromCodePoint(n) : m;
  }
  return m;
});
const inline = (s) => s.replace(/\s+/g, ' ').trim();

// Markers used while converting. Control characters never reach a page as text (clean() in
// lib/http.js turns them into spaces), and they are removed from the input here as well, so only
// the converter itself can write these: \u0001...\u0002 an inline run, \u0003 a line break,
// \u0004...\u0005 code, which is never escaped afterwards.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const CODE_START = '\u0004', CODE_END = '\u0005';

// A code span or fenced block whose fence is longer than any run of backticks inside it, so the
// code cannot close it early. `encoded` is still HTML-escaped (decoded at the end, with the rest).
function longestRun(text, ch) { return Math.max(0, ...(text.match(new RegExp(`${ch}+`, 'g')) || []).map((r) => r.length)); }
function codeSpan(encoded) {
  const code = inline(encoded);
  if (!code) return '';
  const ticks = '`'.repeat(longestRun(decode(code), '`') + 1);
  const pad = /^`|`$/.test(decode(code)) ? ' ' : '';
  return `${CODE_START}${ticks}${pad}${code}${pad}${ticks}${CODE_END}`;
}
function codeBlock(encoded) {
  const code = encoded.replace(/<[^>]+>/g, '').trim();
  const fence = '`'.repeat(Math.max(3, longestRun(decode(code), '`') + 1));
  return `\n\n${CODE_START}${fence}\n${code}\n${fence}${CODE_END}\n\n`;
}

export function htmlToMarkdown(html, base = '') {
  html = String(html).replace(CONTROL, ' ');
  const title = decode(escapeMarkdown(inline((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '')));
  const canonical = (html.match(/<link rel="canonical" href="([^"]+)"/i) || [])[1];
  // The page's own content: <main> (server pages) or <article> (the guide), without the nav.
  let s = (html.match(/<main[^>]*>([\s\S]*)<\/main>/i) || html.match(/<article[^>]*>([\s\S]*)<\/article>/i) || html.match(/<body[^>]*>([\s\S]*)<\/body>/i) || [, html])[1];
  s = s.replace(/<(script|style|nav|canvas|form|button|dialog|svg)[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  // Every run of text is escaped (see the top of this file) before the inn's own tags are turned
  // into Markdown. Code (<pre>, <code>) is the inn's own and is left as it is: Markdown does not
  // read inside it, and its fence is chosen so it cannot be closed early.
  s = s.split(/(<pre[^>]*>[\s\S]*?<\/pre>|<code>[\s\S]*?<\/code>|<[^>]+>)/i)
    .map((part, i, all) => (i % 2 ? part : escapeMarkdown(part, /^<h[1-6][\s>]/i.test(all[i - 1] || '')))).join('');
  const abs = (href) => linkTarget(href.startsWith('/') && base ? base + href : href);

  // Block-level structure first, so inline text can be collapsed safely afterwards.
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => codeBlock(code));
  s = s.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, t) => {
    const rows = [...t.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) => [...r[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => c[1]));
    if (!rows.length) return '';
    const cell = (c) => `\u0001${c}\u0002`;
    const width = Math.max(...rows.map((r) => r.length));
    const lines = rows.map((r) => `| ${r.map(cell).join(' | ')} |`);
    lines.splice(1, 0, `|${' --- |'.repeat(width)}`);
    return `\n\n${lines.join('\n')}\n\n`;
  });
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n\n${'#'.repeat(Number(n))} \u0001${t}\u0002\n\n`)
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, t) => `\n\n> \u0001${t}\u0002\n\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, t) => `\n- \u0001${t}\u0002`)
    .replace(/<\/?(ul|ol)[^>]*>/gi, '\n')
    .replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, (_, t) => `\n\n\u0001${t}\u0002\n\n`)
    .replace(/<(article|section|div|header|footer|main)[^>]*>|<\/(article|section|div|header|footer|main)>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\u0003');

  // Inline pieces between the \u0001...\u0002 markers. Emphasis and link text are trimmed: "** x**"
  // is not bold in Markdown, so a mark next to a space would show as stray asterisks.
  const mark = (m, t) => { const x = inline(t); return x ? `${m}${x}${m}` : ''; };
  const inlineMd = (t) => inline(t
    .replace(/<code>([\s\S]*?)<\/code>/gi, (_, c) => codeSpan(c))
    .replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => `[${inline(text.replace(/<[^>]+>/g, ''))}](${abs(href)})`)
    .replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, (_, __, x) => mark('**', x))
    .replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, (_, __, x) => mark('*', x))
    .replace(/<[^>]+>/g, ''));
  // Tags are removed while the text is still escaped, and entities decoded exactly once at
  // the end: decoding twice would turn a visitor's "&lt;img ...&gt;" into a real tag.
  s = s.replace(/\u0001([\s\S]*?)\u0002/g, (_, t) => inlineMd(t))
    .replace(/<[^>]+>/g, '');
  s = decode(s);

  // The page's own <h1> is its title; pages without one get the <title>.
  const head = title && !/^# /m.test(s) ? `# ${title}\n\n` : '';
  const source = canonical ? `\n\n---\nSource: ${linkTarget(decode(canonical))}` : '';
  return neutralise(`${head}${s}${source}`)
    .replace(/\u0003\s*/g, '  \n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// `text` is one run of HTML-escaped text between two tags. See the top of this file. Right after
// the "# " of a heading, "1." or "-" starts nothing, so those are left as they are there.
function escapeMarkdown(text, inHeading = false) {
  const escaped = text
    .replace(/(&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);)|([\\`*_[\]|~#@])/gi, (_, entity, ch) => (entity ? (/^&(lt|gt|amp);$/i.test(entity) ? '\\' + entity : entity) : '\\' + ch))
    .replace(/([a-z]):(?=\S)/gi, '$1\\:')
    .replace(/(www)\./gi, '$1\\.');
  return inHeading ? escaped : escaped
    .replace(/^(\s*)([-+=])/, '$1\\$2')
    .replace(/^(\s*\d+)([.)])/, '$1\\$2');
}

// A link target the inn wrote (or the site's address): characters that would end or break a
// Markdown link destination are percent-encoded.
function linkTarget(href) {
  return String(href).replace(/[\s()<>\\`]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

// A last guard on the finished Markdown, outside code: any "<" or "&" that could start raw HTML
// or a character reference and is not already escaped gets a backslash. Escaped means preceded
// by an odd number of backslashes ("\\<" is an escaped backslash followed by a live "<").
// Code is recognised only by the converter's own markers, never by backticks in the text.
function neutralise(md) {
  const guard = (part) => part.replace(/(\\*)(<|&(?=#?[a-z0-9]+;))/gi, (m, slashes, c) => (slashes.length % 2 ? m : `${slashes}\\${c}`));
  return md.split(/(\u0004[\s\S]*?\u0005)/).map((part, i) => (i % 2 ? part.slice(1, -1) : guard(part))).join('');
}

// "text/markdown" in the Accept header, or ?format=md.
export function wantsMarkdown(req) {
  return String(req.headers?.accept || '').includes('text/markdown') || String(req.query?.format || '') === 'md';
}
