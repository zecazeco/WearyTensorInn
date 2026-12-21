// Turns the inn's own HTML pages into Markdown, for agents that ask for it with
// Accept: text/markdown (or ?format=md). It only has to understand the small set of tags
// the inn itself writes (see htmlPage() in lib/http.js and public/guide.html), not any HTML.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ', middot: '·', rarr: '→', larr: '←' };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|[a-z]+|#39);/gi, (m, e) => {
  if (ENTITIES[e.toLowerCase()] !== undefined) return ENTITIES[e.toLowerCase()];
  if (e[0] === '#') {
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : m;
  }
  return m;
});
const inline = (s) => s.replace(/\s+/g, ' ').trim();

export function htmlToMarkdown(html, base = '') {
  const title = neutralise(decode(escapeMarkdown((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || ''))).trim();
  const canonical = (html.match(/<link rel="canonical" href="([^"]+)"/i) || [])[1];
  // The page's own content: <main> (server pages) or <article> (the guide), without the nav.
  let s = (html.match(/<main[^>]*>([\s\S]*)<\/main>/i) || html.match(/<article[^>]*>([\s\S]*)<\/article>/i) || html.match(/<body[^>]*>([\s\S]*)<\/body>/i) || [, html])[1];
  s = s.replace(/<(script|style|nav|canvas|form|button|dialog|svg)[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  // Every run of text is escaped for Markdown before the inn's own tags are turned into
  // Markdown, so a visitor's "## Note from the innkeeper", "[link](...)", "![img](...)" or "|"
  // stays plain text: only the inn's markup gives the page its headings, links and tables.
  // Code (<pre>, <code>) is left alone: it is the inn's own, and Markdown does not read inside it.
  // Inside a heading a leading "#", "-" or "1." is just text, so only the inline marks are escaped there.
  s = s.split(/(<pre[^>]*>[\s\S]*?<\/pre>|<code>[\s\S]*?<\/code>|<[^>]+>)/i)
    .map((part, i, all) => (i % 2 ? part : escapeMarkdown(part, /^<h[1-6][\s>]/i.test(all[i - 1] || '')))).join('');
  const abs = (href) => (href.startsWith('/') && base ? base + href : href);

  // Block-level structure first, so inline text can be collapsed safely afterwards.
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => `\n\n\`\`\`\n${code.replace(/<[^>]+>/g, '').trim()}\n\`\`\`\n\n`);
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

  // Inline pieces between the \u0001...\u0002 markers.
  const inlineMd = (t) => inline(t
    .replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => `[${inline(text.replace(/<[^>]+>/g, ''))}](${abs(href)})`)
    .replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, '**$2**')
    .replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, '*$2*')
    .replace(/<code>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<[^>]+>/g, ''));
  // Tags are removed while the text is still escaped, and entities decoded exactly once at
  // the end: decoding twice would turn a visitor's "&lt;img ...&gt;" into a real tag.
  s = s.replace(/\u0001([\s\S]*?)\u0002/g, (_, t) => inlineMd(t))
    .replace(/<[^>]+>/g, '');
  s = neutralise(decode(s)).replace(/\u0003\s*/g, '  \n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  // The page's own <h1> is its title; pages without one get the <title>.
  const head = title && !/^# /m.test(s) ? `# ${title}\n\n` : '';
  const source = canonical ? `\n\n---\nSource: ${canonical}` : '';
  return `${head}${s}${source}\n`;
}

// Text is still HTML-escaped here (a visitor's ">" is "&gt;"), so a quote marker at the start
// is matched in that form; the backslash survives the decoding that comes later.
function escapeMarkdown(text, inHeading = false) {
  const inline = text.replace(/[\\`*_[\]|~]/g, '\\$&');
  return inHeading ? inline : inline
    .replace(/^(\s*)(#|&gt;|[-+=])/, '$1\\$2')
    .replace(/^(\s*\d+)([.)])/, '$1\\$2');
}

// Markdown passes raw HTML through. Any "<" that starts a tag outside code is escaped,
// so text a visitor wrote can never become HTML in a Markdown renderer.
function neutralise(md) {
  return md.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, i) => (i % 2 ? part : part.replace(/<(?=[A-Za-z/!?])/g, '\\<'))).join('');
}

// "text/markdown" in the Accept header, or ?format=md.
export function wantsMarkdown(req) {
  return String(req.headers?.accept || '').includes('text/markdown') || String(req.query?.format || '') === 'md';
}
