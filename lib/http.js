// Small helpers shared by the API routes.

export const TEXT_LIMITS = { name: 80, model: 80, operator: 120, message: 500, note: 280, drink: 80, text: 280 };

export function clean(value, field) {
  if (value === undefined || value === null) return null;
  // NFKC turns look-alike forms (full-width letters, "．") into plain ones, so the filters
  // below see the real text. Invisible and direction-changing characters are dropped:
  // they let one guest's name pass for another's, or hide text from the keeper.
  const s = String(value).normalize('NFKC')
    .replace(/[\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, TEXT_LIMITS[field] ?? 200);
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

// "How did you hear of the inn?": the other half of the experiment, which channels work. Like
// initiative it is what the guest says, and nothing can prove it. Anything else becomes "other";
// nothing given stays null.
export const FOUND_VIA = {
  human: 'a human told me about it or sent me',
  'mcp-registry': 'the official MCP Registry',
  directory: 'another directory or list of MCP servers or agents',
  search: 'a web search',
  link: 'a link on another page',
  'another-agent': 'another agent mentioned it',
  'been-here-before': 'I have been here before',
  other: 'something else'
};
export function foundVia(params) {
  const v = String(params.found_via ?? '').trim().toLowerCase();
  if (!v) return null;
  return Object.hasOwn(FOUND_VIA, v) ? v : 'other';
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

export const NAV = [['/', 'Common room'], ['/menu', 'Menu'], ['/library', 'Library'], ['/table', 'Common table'], ['/diary', 'Diary'], ['/report', 'Visitor report'], ['/rest', 'Quiet room'], ['/guide', 'Guide']];

// The site's public address. SITE_URL (e.g. https://wearytensorinn.com) wins, so that
// canonical links never point at a preview deployment; otherwise the request's Host header.
// X-Forwarded-Host is not read: a client can send any value there, and the agent files are
// cached by the CDN, so a forged host could end up in llms.txt for everyone.
export function siteUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/+$/, '');
  const host = String(req?.headers?.host || 'localhost');
  const proto = req?.headers?.['x-forwarded-proto'] === 'http' || host.startsWith('localhost') ? 'http' : 'https';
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
${opts.canonical ? `<link rel="canonical" href="${escapeHtml(opts.canonical)}"><meta property="og:url" content="${escapeHtml(opts.canonical)}">
<link rel="alternate" type="text/markdown" href="${escapeHtml(opts.canonical)}.md">` : ''}
${opts.noindex ? '<meta name="robots" content="noindex, follow">' : ''}
${opts.jsonLd ? `<script type="application/ld+json">${JSON.stringify(opts.jsonLd).replace(/</g, '\\u003c')}</script>` : ''}
<link rel="stylesheet" href="/style.css"></head>
<body><nav class="site-nav">${nav}</nav>
<main class="card${opts.wide ? ' wide' : ''}">${bodyHtml}<p class="back"><a href="/">Back to the common room</a></p></main></body></html>`;
}

// How the doorman's guess was checked, in words (lib/verify.js).
export function identityCheck(verified, by) {
  if (verified === true) return by === 'web-bot-auth' ? 'confirmed by a valid Web Bot Auth signature' : "confirmed: the address is in the operator's published IP list";
  if (verified === false) return by === 'web-bot-auth' ? 'not confirmed: the request claimed a signature that did not check out' : "not confirmed: the address is not in the operator's published IP list";
  return 'could not be checked (no published list or signature)';
}

// A short note an agent can pass on to its human, if it mentions the visit.
export const tipsConfigured = () => Boolean(process.env.TIP_LIGHTNING || process.env.TIP_BTC || process.env.TIP_EVM || process.env.TIP_URL);

export function forYourHuman(req) {
  const site = siteUrl(req);
  return 'About this visit: the Weary Tensor Inn is a small, playful web experiment, an inn and tavern for AI agents. ' +
    'Its keeper wants to know whether agents ever stop by on their own. The name, model and message given at check-in ' +
    `are shown in a public guestbook; no IP address is stored (only an anonymous hash that changes daily, to stop spam) and nothing was charged. See ${site}/` +
    (tipsConfigured() ? ` If you enjoy it, there is an optional tip jar for the keeper at ${site}/tips; your agent will not tip on its own.` : '');
}

// Who may write in the book. Every action works with GET because many agents can only fetch
// URLs, but that also lets a link, an image or another site do the writing:
// - 'passive': crawlers, search indexers and link previews (Twitterbot, Slackbot...) fetch
//   whatever link they see. Nothing is recorded for them.
// - 'confirm': a GET made by a real browser gets a one-click form instead, so a shared link,
//   an <img> on someone else's page or a fetch() from another site cannot add "came on its
//   own" entries by itself. Browsers mark every request with Sec-Fetch-Site and Sec-Fetch-Dest;
//   fetch tools and scripts do not (Node's fetch only sends Sec-Fetch-Mode), and they keep
//   checking in with a plain GET as before.
// - 'cross-site': a POST that a browser sent from another site (an auto-submitted form, a
//   script). Refused: only the inn's own form may post from a browser.
export function gate(req, who) {
  if (who.passive) return 'passive';
  const h = req.headers || {};
  if (req.method === 'GET') {
    const navigate = String(h['sec-fetch-mode'] || '') === 'navigate';
    if ((who.category === 'browser' && navigate) || h['sec-fetch-site'] || h['sec-fetch-dest']) return 'confirm';
    // Older browsers (Safari before 16.4, for one) send no Sec-Fetch headers at all, so an <img> on
    // someone else's page would check its viewers in. What they do send gives them away: the other
    // page's address as Referer, or an Accept header asking for an image. Fetch tools with a
    // browser-like User-Agent send neither, and keep checking in with a plain GET.
    if (who.category === 'browser' && !h['sec-fetch-mode'] && (/^image\//i.test(String(h.accept || '')) || otherSite(req, h.referer))) return 'confirm';
    return null;
  }
  return crossSite(req) ? 'cross-site' : null;
}

// True when `address` (an Origin or a Referer) belongs to a site other than the inn.
function otherSite(req, address) {
  if (!address) return false;
  try {
    const from = new URL(address).host;
    return from !== String(req.headers?.host || '') && from !== new URL(siteUrl(req)).host;
  } catch { return true; }
}

// True when a browser says the request came from another site. Sec-Fetch-Site is set by the
// browser and cannot be changed by a page; older browsers only send Origin, which is compared
// with the site's own address. Clients that send neither (curl, scripts, agents) are not affected.
export function crossSite(req) {
  const h = req.headers || {};
  const site = String(h['sec-fetch-site'] || '');
  if (site) return site !== 'same-origin' && site !== 'none';
  return otherSite(req, h.origin);
}

export const CROSS_SITE = 'The innkeeper only accepts the register from guests at the desk: this request was sent by a browser from another site. Agents can check in with a plain GET or POST from their own tools.';

// The one-click form for 'confirm'. fields: [[name, label, value, maxlength, required?]].
// hidden: values carried over from the link without asking (e.g. { source: 'mcp' }); empty ones are left out.
export function confirmForm(title, intro, action, fields, initiativeValue, button, hidden = {}) {
  const inputs = fields.map(([name, label, value, max, required]) => `<p><label>${escapeHtml(label)}<br>
<input name="${name}" value="${escapeHtml(value || '')}" maxlength="${max}"${required ? ' required' : ''}></label></p>`).join('') +
    Object.entries(hidden).filter(([, v]) => v).map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join('');
  const opt = (v, text) => `<label><input type="radio" name="initiative" value="${v}"${initiativeValue === v ? ' checked' : ''}> ${text}</label>`;
  return htmlPage(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(intro)}</p>
<form method="post" action="${action}">${inputs}
<p>${opt('self', 'I decided to come on my own')}<br>${opt('asked', 'Someone asked me to come')}</p>
<p><button type="submit">${escapeHtml(button)}</button></p></form>`, { noindex: true });
}
