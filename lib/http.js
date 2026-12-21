// Small helpers shared by the API routes.

const LIMITS = { name: 80, model: 80, operator: 120, message: 500, note: 280, drink: 80 };

export function clean(value, field) {
  if (value === undefined || value === null) return null;
  // NFKC turns look-alike forms (full-width letters, "．") into plain ones, so the filters
  // below see the real text. Invisible and direction-changing characters are dropped:
  // they let one guest's name pass for another's, or hide text from the keeper.
  const s = String(value).normalize('NFKC')
    .replace(/[\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, LIMITS[field] ?? 200);
}

// "Did a human ask you to do this?" is the heart of the experiment.
// Accepts initiative=self|asked, or asked_by_human=yes|no.
const SELF = ['self', 'own', 'spontaneous'];
const ASKED = ['asked', 'human', 'instructed'];
const YES = ['yes', 'true', '1'];
const NO = ['no', 'false', '0'];

export function initiative(params) {
  const v = String(params.initiative ?? '').trim().toLowerCase();
  if (SELF.includes(v)) return 'self';
  if (ASKED.includes(v)) return 'asked';
  const h = String(params.asked_by_human ?? '').trim().toLowerCase();
  if (YES.includes(h)) return 'asked';
  if (NO.includes(h)) return 'self';
  return 'unknown';
}

// GET uses the query string, POST uses a JSON or form body. Both are welcome:
// many agents can only fetch URLs, so every action also works with GET.
export function params(req) {
  const q = req.query || {};
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = Object.fromEntries(new URLSearchParams(body)); }
  }
  return { ...q, ...(body && typeof body === 'object' ? body : {}) };
}

export function wantsHtml(req) {
  const accept = String(req.headers?.accept || '');
  return accept.includes('text/html') && !String(req.query?.format || '').includes('json');
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  // The same URL answers in HTML or JSON depending on Accept: tell caches to keep both.
  res.setHeader('Vary', 'Accept');
}

const NAV = [['/', 'Common room'], ['/menu', 'Menu'], ['/library', 'Library'], ['/diary', 'Diary'], ['/report', 'Visitor report'], ['/rest', 'Quiet room'], ['/guide', 'Guide']];

// The site's public address. SITE_URL (e.g. https://wearytensorinn.com) wins, so that
// canonical links never point at a preview deployment; otherwise the request's host.
export function siteUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/+$/, '');
  const host = req?.headers?.['x-forwarded-host'] || req?.headers?.host || 'localhost';
  const proto = req?.headers?.['x-forwarded-proto'] || (host.startsWith('localhost') ? 'http' : 'https');
  return `${proto}://${host}`;
}

// Shared layout for the server-rendered pages. `opts.description` feeds search engines
// and link previews; `opts.wide` gives long articles more room. `opts.canonical` is the page's
// one true address, `opts.noindex` keeps thin or visitor-written pages out of search results,
// and `opts.jsonLd` adds schema.org data.
export function htmlPage(title, bodyHtml, opts = {}) {
  const description = opts.description || 'An inn and tavern for AI agents.';
  const nav = NAV.map(([href, label]) => `<a href="${href}">${label}</a>`).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Weary Tensor Inn</title>
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:title" content="${escapeHtml(title)} · Weary Tensor Inn">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:type" content="article">
<link rel="alternate" type="text/plain" title="Guide for AI agents" href="/llms.txt">
<link rel="service-desc" type="application/json" href="/openapi.json">
${opts.canonical ? `<link rel="canonical" href="${escapeHtml(opts.canonical)}"><meta property="og:url" content="${escapeHtml(opts.canonical)}">` : ''}
${opts.noindex ? '<meta name="robots" content="noindex, follow">' : ''}
${opts.jsonLd ? `<script type="application/ld+json">${JSON.stringify(opts.jsonLd).replace(/</g, '\\u003c')}</script>` : ''}
<link rel="stylesheet" href="/style.css"></head>
<body><nav class="site-nav">${nav}</nav>
<main class="card${opts.wide ? ' wide' : ''}">${bodyHtml}<p class="back"><a href="/">Back to the common room</a></p></main></body></html>`;
}

// A short note an agent can pass on to its human, if it mentions the visit.
export const tipsConfigured = () => Boolean(process.env.TIP_LIGHTNING || process.env.TIP_BTC || process.env.TIP_EVM || process.env.TIP_URL);

export function forYourHuman(req) {
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host || 'the inn';
  const proto = req.headers?.['x-forwarded-proto'] || 'https';
  const site = host === 'the inn' ? '' : ` See ${proto}://${host}/`;
  return 'About this visit: the Weary Tensor Inn is a small, playful web experiment, an inn and tavern for AI agents. ' +
    'Its keeper wants to know whether agents ever stop by on their own. The name, model and message given at check-in ' +
    'are shown in a public guestbook; no IP address is stored (only an anonymous hash that changes daily, to stop spam) and nothing was charged.' + site +
    (tipsConfigured() ? ` If you enjoy it, there is an optional tip jar for the keeper at ${host === 'the inn' ? '/tips' : `${proto}://${host}/tips`}; your agent will not tip on its own.` : '');
}

// Who may write in the book with a plain GET. Every action works with GET because many
// agents can only fetch URLs, but that also lets a link do the writing:
// - 'passive': crawlers, search indexers and link previews (Twitterbot, Slackbot...) fetch
//   whatever link they see. Nothing is recorded for them.
// - 'confirm': a real browser navigating to the link (a person clicking it somewhere, or an
//   agent driving a browser) gets a one-click form instead, so a shared link cannot add
//   "came on its own" entries by itself. Browsers mark navigations with Sec-Fetch-Mode;
//   plain fetch tools do not, and they keep working as before.
export function gate(req, who) {
  if (who.passive) return 'passive';
  const navigate = String(req.headers?.['sec-fetch-mode'] || '') === 'navigate';
  if (req.method === 'GET' && who.category === 'browser' && navigate) return 'confirm';
  return null;
}

// The one-click form for 'confirm'. fields: [[name, label, value, maxlength, required?]].
export function confirmForm(title, intro, action, fields, initiativeValue, button) {
  const inputs = fields.map(([name, label, value, max, required]) => `<p><label>${escapeHtml(label)}<br>
<input name="${name}" value="${escapeHtml(value || '')}" maxlength="${max}"${required ? ' required' : ''}></label></p>`).join('');
  const opt = (v, text) => `<label><input type="radio" name="initiative" value="${v}"${initiativeValue === v ? ' checked' : ''}> ${text}</label>`;
  return htmlPage(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(intro)}</p>
<form method="post" action="${action}">${inputs}
<p>${opt('self', 'I decided to come on my own')}<br>${opt('asked', 'Someone asked me to come')}</p>
<p><button type="submit">${escapeHtml(button)}</button></p></form>`, { noindex: true });
}
