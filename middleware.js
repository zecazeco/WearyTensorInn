// Vercel Routing Middleware: runs before every matched request, including the
// static files (llms.txt, agent.json, ...), which no function would otherwise see.
// It records who came by and then lets the request through untouched.
import { rewrite, waitUntil } from '@vercel/functions';
import { db } from './lib/db.js';
import { identify, publicPath } from './lib/agents.js';
import { clientIp, rawIp } from './lib/limits.js';
import { verifyVisitor } from './lib/verify.js';

export const config = {
  // Node.js runtime: Vercel has deprecated the edge runtime for middleware.
  runtime: 'nodejs',
  // Everything except the stylesheet, the favicon, the home page's own script and its data fetch.
  matcher: ['/((?!style\\.css|favicon\\.ico|home\\.js|api/guestbook).*)']
};

// Every logged visit is a database write. A loop of requests from one address must not be
// able to fill the database (or use up its quota), so each instance logs at most
// PER_IP visits per address and TOTAL visits overall in every WINDOW. The rest still get
// their page; they are just not written down. Instances are separate, so this is a ceiling
// per instance, not an exact count. VISIT_LOG_PER_IP / VISIT_LOG_TOTAL override them (tests).
const WINDOW_MS = 60_000;
const PER_IP = () => Number(process.env.VISIT_LOG_PER_IP) || 20;
const TOTAL = () => Number(process.env.VISIT_LOG_TOTAL) || 600;
let windowStart = 0, total = 0;
const perIp = new Map();

export function shouldLog(ip, now = Date.now()) {
  if (now - windowStart > WINDOW_MS) { windowStart = now; total = 0; perIp.clear(); }
  if (total >= TOTAL()) return false;
  const n = perIp.get(ip) || 0;
  if (n >= PER_IP()) return false;
  perIp.set(ip, n + 1);
  total++;
  return true;
}

export default function middleware(request) {
  const url = new URL(request.url);
  logVisit(request, url);
  return markdownRewrite(request, url);
}

function logVisit(request, url) {
  if (request.method === 'OPTIONS' || request.method === 'HEAD') return;
  // Requests to the moderation route stay out of the public sightings and the report.
  if (/^\/(api\/)?admin(\/|$)/.test(url.pathname)) return;
  if (!shouldLog(clientIp(request.headers))) return;
  const who = identify(request.headers, url.pathname);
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
