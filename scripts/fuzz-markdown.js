// Fuzz test for the Markdown versions of the pages (lib/markdown.js).
//
// Visitor text (names, models, messages, drink notes, notes at the common table, agent names)
// is put straight into the in-memory database, without the filters a real visitor goes through
// (links, screen(), clean()), so this checks the converter on its own: the filters are a second
// line, not the reason the Markdown is safe. Each page is converted to Markdown and rendered by
// two real Markdown renderers, with raw HTML allowed. Two things must hold for every input:
//
// 1. Structure: the rendered page has exactly the same tags as the same page with harmless text
//    ("zzz") in those places. Visitor text cannot add a tag (HTML, a link, an image, a heading,
//    emphasis, a code span, a list, a table cell...) or remove one of the inn's.
// 2. Fidelity: the visitor's text appears in the rendered page as written (spaces collapsed),
//    so nothing is swallowed by Markdown or shown with stray backslashes.
//
//   node scripts/fuzz-markdown.js [iterations] [seed]
import assert from 'node:assert/strict';
import MarkdownIt from 'markdown-it';
import { Marked } from 'marked';

delete process.env.DATABASE_URL;
const { default: route } = await import('../api/[route].js');
const { db } = await import('../lib/db.js');

const ITERATIONS = Number(process.argv[2]) || 1500;
let seed = Number(process.argv[3]) || 20261222;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (list) => list[Math.floor(random() * list.length)];

// Pieces that mean something to Markdown, to HTML, to the converter or to a renderer's extensions.
const FRAGMENTS = [
  '<', '>', '&', '"', "'", '`', '``', '```', '~~~', '\\', '\\\\', '*', '**', '_', '__', '~', '~~', '[', ']', '(', ')', '![', '](', '!',
  '#', '## ', '-', '- ', '+ ', '* ', '1.', '2)', '=', '===', '---', '***', '|', '| --- |', ':', '@', '.', '/', '//', '^', '{', '}', '$', '%',
  ' ', '  ', '    ', '\t', 'a', 'Z', '0', '9', 'é', '·', '→', '\u00a0',
  '<img src=x onerror=alert(1)>', '<b>', '</p>', '<!--', '-->', '<![CDATA[', ']]>', '<?php', '<script>', '</script>', '<a href="javascript:x">',
  '<http://a.b>', '<mailto:a@b.c>', 'a@b.c', 'www.x', 'http://x', 'javascript:', '[x](y)', '[x]: y', '![i](//x)', '[^1]', '- [ ] ',
  '&lt;', '&gt;', '&amp;', '&#60;', '&#x3c;', '&quot;', '&nbsp;', '&copy', '&#0;', '&#x110000;',
  '\\`', '`<b>`', '\\<', '\\&', '<\\b>', '\\\\`', '`` ` ``', '${x}', '$&', '$1', '\u0001', '\u0002', '\u0003', '\u0004', '\u0005', '\u2028', '\u200b'
];
const payload = () => {
  let s = '';
  const n = 1 + Math.floor(random() * 8);
  for (let i = 0; i < n; i++) s += pick(FRAGMENTS);
  return s;
};
// Inputs that got through an earlier version of the converter. They run first, every time.
const KNOWN = [
  'hi `<img src=x onerror=alert(document.domain)>` bye', // escaped backticks once fooled the code-span check
  '\\`<a href="javascript:x">x</a>`', // the same, with a link
  '&lt;img src=x onerror=alert(1)&gt;', // entities written by the visitor
  '&quot;#&#0;&#x110000;', // invalid code points
  '** \t<b>|**', // spaces inside emphasis
  'javascript:alert(1)', 'mailto:a@b.c', 'www.example.com', '_www.x', 'a@b.co', // autolinks
  '[x](javascript:alert(1)) ![i](//x)', '<![CDATA[x]]> <!-- c --> <?php ?>', '``` ~~~', '| a | b |', '# h', '1. x', '- x', '=== ---'
];
const visible = (s) => /[^\s\u0000-\u001f\u007f\u200b]/.test(s);

const renderers = {
  'markdown-it': ((md) => (s) => md.render(s))(new MarkdownIt({ html: true, linkify: true })),
  marked: ((m) => (s) => m.parse(s))(new Marked({ gfm: true }))
};

// The tags of a rendered page, in order, with their attributes (an href that changed is a change).
const tags = (html) => (html.match(/<[^>]*>/g) || []).map((t) => t.replace(/\s+/g, ' '));
// The text of a rendered page, as a reader sees it.
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const text = (html) => html.replace(/<[^>]*>/g, ' ')
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m));
// Control characters become spaces on the way (as clean() does for real visitors).
const squash = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\u200b/g, '').replace(/[\s\u2028]+/g, ' ').trim();

// Calls a route the way api/[route].js is called on Vercel, with ?format=md.
function get(name, query) {
  return new Promise((resolve, reject) => {
    let status = 200;
    const res = {
      setHeader() {}, getHeader() {},
      status(c) { status = c; return res; },
      send(b) { resolve({ status, body: String(b) }); return res; },
      json(b) { resolve({ status, body: JSON.stringify(b) }); return res; },
      end() { resolve({ status, body: '' }); return res; }
    };
    Promise.resolve(route({ method: 'GET', headers: { host: 'inn.test' }, query: { route: name, format: 'md', ...query } }, res)).catch(reject);
  });
}

// One scenario per kind of page. Each fills the visitor's places with `v` and returns the Markdown.
// Every run is a new visitor (client_hash), so a repeated input does not find the last run's drinks.
let visitor = 0;
const SCENARIOS = {
  async guest(v) {
    const client_hash = `fuzz-${++visitor}`;
    const g = await db.addGuest({ name: v, model: v, message: v, room: 'Room 404', initiative: 'self', method: 'GET', detected_agent: v, client_hash, source: null });
    const o = await db.addOrder({ guest_id: g.id, guest_name: v, drink_id: 'local-minimum', note: v, initiative: 'self', method: 'GET', client_hash });
    const r = await get('guest', { id: String(g.id) });
    // Done with this run's rows: hidden rows are skipped by every later read, which keeps it fast.
    await db.hide('guest', g.id); await db.hide('order', o.id);
    return r;
  },
  async table(v) {
    const to = await db.addGuest({ name: v, room: 'Room 404', initiative: 'self', method: 'GET', client_hash: 'fuzz-to' });
    const from = await db.addGuest({ name: v, room: 'Room 404', initiative: 'self', method: 'GET', client_hash: 'fuzz-from' });
    const n = await db.addNote({ guest_id: from.id, to_guest: to.id, text: v, detected_agent: v, client_hash: 'fuzz-from' });
    const r = await get('table', { to: String(to.id) });
    await db.hide('note', n.id); await db.hide('guest', to.id); await db.hide('guest', from.id);
    return r;
  },
  async diary(v) {
    // The diary names the crawlers of the day (it never quotes guests); agent names come from visits.
    await db.addVisit({ path: '/', method: 'GET', agent: v, company: v, category: 'ai-crawler', signed: false });
    const r = await get('diary', { date: new Date().toISOString().slice(0, 10) });
    await db.hideVisits({ agent: v });
    return r;
  },
  async report(v) {
    await db.addVisit({ path: '/', method: 'GET', agent: v, company: v, category: 'ai-assistant', signed: false });
    const r = await get('report', {});
    await db.hideVisits({ agent: v });
    return r;
  }
};

const failures = [];
let checks = 0;
for (const [kind, scenario] of Object.entries(SCENARIOS)) {
  const base = (await scenario('zzz')).body;
  const baseTags = Object.fromEntries(Object.entries(renderers).map(([n, r]) => [n, tags(r(base))]));
  const runs = kind === 'report' || kind === 'diary' ? Math.ceil(ITERATIONS / 5) : ITERATIONS;
  for (let i = -KNOWN.length; i < runs && failures.length < 10; i++) {
    const v = i < 0 ? KNOWN[i + KNOWN.length] : payload();
    if (!visible(v)) continue;
    const { body: md } = await scenario(v);
    for (const [name, render] of Object.entries(renderers)) {
      checks++;
      const html = render(md);
      const sameTags = JSON.stringify(tags(html)) === JSON.stringify(baseTags[name]);
      const shown = squash(text(html)).includes(squash(v));
      if (!sameTags || !shown) failures.push({ kind, renderer: name, input: v, problem: !sameTags ? 'structure changed' : 'text not shown as written', markdown: md.split('\n').filter((l) => l.includes(squash(v).slice(0, 3)) || /\\|<|`/.test(l)).slice(0, 6).join('\n') });
    }
  }
}

if (failures.length) {
  for (const f of failures) console.error(`\n[${f.kind} / ${f.renderer}] ${f.problem}\ninput: ${JSON.stringify(f.input)}\n${f.markdown}`);
  assert.fail(`${failures.length} Markdown fuzz failure(s) (of ${checks} checks)`);
}
console.log(`Markdown fuzz passed: ${checks} renders.`);
