// Vercel Routing Middleware: runs before every matched request, including the
// static files (llms.txt, agent.json, ...), which no function would otherwise see.
// It records who came by and then lets the request through untouched.
import { rewrite, waitUntil } from '@vercel/functions';
import { db } from './lib/db.js';
import { identify, publicPath } from './lib/agents.js';
import { clientIp, logLimiter, rawIp } from './lib/limits.js';
import { verifyVisitor } from './lib/verify.js';

export const config = {
  // Node.js runtime: Vercel has deprecated the edge runtime for middleware.
  runtime: 'nodejs',
  // Everything except the stylesheet, the favicon, the home page's own script and its two data
  // fetches, which every open home page repeats every 30 seconds. ownRequest() below already
  // leaves out everything a page of the inn asks for by itself; this list only spares those
  // frequent requests the middleware run, and covers browsers that send no Sec-Fetch headers.
  matcher: ['/((?!style\\.css|favicon\\.ico|home\\.js|api/guestbook|api/door).*)']
};

// Every logged visit is a database write. A loop of requests from one address must not be
// able to fill the database (or use up its quota), so each instance logs at most
// 20 visits per address and 600 overall a minute (see logLimiter). The rest still get their
// page; they are just not written down. VISIT_LOG_PER_IP / VISIT_LOG_TOTAL override them (tests).
export const shouldLog = logLimiter({
  perIp: () => Number(process.env.VISIT_LOG_PER_IP) || 20,
  total: () => Number(process.env.VISIT_LOG_TOTAL) || 600
});

export default function middleware(request) {
  const url = new URL(request.url);
  logVisit(request, url);
  return markdownRewrite(request, url);
}

// A request a page of the inn made by itself: its scripts, styles and images, and its data fetches
// (the guestbook and the door every 30 seconds, the library and the tip jar on a click). Browsers
// mark them Sec-Fetch-Site: same-origin, and only a click on a link or a typed address is a
// navigation. The page view itself was logged when it was opened, so these are not visits.
// A script could send the same headers, but that only keeps itself out of the log.
export function ownRequest(headers) {
  const mode = headers.get('sec-fetch-mode');
  return headers.get('sec-fetch-site') === 'same-origin' && Boolean(mode) && mode !== 'navigate';
}

function logVisit(request, url) {
  if (request.method === 'OPTIONS' || request.method === 'HEAD') return;
  if (ownRequest(request.headers)) return;
  // Requests to the moderation route stay out of the public sightings and the report.
  if (/^\/(api\/)?admin(\/|$)/.test(url.pathname)) return;
  if (!shouldLog(clientIp(request.headers))) return;
  const who = identify(request.headers);
  const visit = {
    // Only the inn's own pages are saved by name; made-up URLs become "(other)".
    path: publicPath(url.pathname),
    method: request.method.slice(0, 10),
    agent: who.agent,
    company: who.company,
    category: who.category,
    signed: who.signed,
    user_agent: (request.headers.get('user-agent') || '').slice(0, 500) || null,
    referer: (request.headers.get('referer') || '').slice(0, 300) || null,
    country: (request.headers.get('x-vercel-ip-country') || '').slice(0, 2) || null
  };
  // Checked (official IP lists, Web Bot Auth) and saved after the response goes out, so visitors
  // never wait. The IP address is only used for the comparison and is not saved.
  const checked = verifyVisitor(who, request.headers, { ip: rawIp(request.headers), authority: request.headers.get('host') || url.host });
  waitUntil(checked.then((v) => db.addVisit({ ...visit, ...v })).catch((e) => console.error('visit log failed', e)));
}

// The home page and the guide are static HTML files. An agent that asks for Markdown gets
// a Markdown version from /api/page instead (the other pages convert themselves).
// Every page also has a Markdown twin at the same address plus ".md" (/menu.md, /index.md),
// the convention llms.txt suggests, for tools that cannot send an Accept header.
const STATIC_PAGES = { '/': 'home', '/index.html': 'home', '/guide': 'guide', '/guide.html': 'guide' };
export function markdownTwin(pathname) {
  if (!pathname.endsWith('.md')) return null;
  const page = pathname === '/index.md' ? '/' : pathname.slice(0, -3);
  if (STATIC_PAGES[page]) return `/api/page?name=${STATIC_PAGES[page]}`;
  let m;
  if (/^\/(menu|library|diary|report|rest|table|tips)$/.test(page)) return `/api${page}?format=md`;
  if ((m = page.match(/^\/menu\/([a-z0-9-]{1,60})$/))) return `/api/drink?id=${m[1]}&format=md`;
  if ((m = page.match(/^\/guest\/(\d{1,10})$/))) return `/api/guest?id=${m[1]}&format=md`;
  if ((m = page.match(/^\/diary\/(\d{4}-\d{2}-\d{2})$/))) return `/api/diary?date=${m[1]}&format=md`;
  return null;
}

function markdownRewrite(request, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
  const twin = markdownTwin(url.pathname);
  if (twin) return rewrite(new URL(twin, url));
  const name = STATIC_PAGES[url.pathname];
  if (!name || request.method !== 'GET') return undefined;
  const md = (request.headers.get('accept') || '').includes('text/markdown') || url.searchParams.get('format') === 'md';
  return md ? rewrite(new URL(`/api/page?name=${name}`, url)) : undefined;
}
