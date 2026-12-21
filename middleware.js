// Vercel Routing Middleware: runs before every matched request, including the
// static files (llms.txt, agent.json, ...), which no function would otherwise see.
// It records who came by and then lets the request through untouched.
import { waitUntil } from '@vercel/functions';
import { db } from './lib/db.js';
import { identify, publicPath } from './lib/agents.js';
import { clientIp } from './lib/limits.js';

export const config = {
  // Node.js runtime: Vercel has deprecated the edge runtime for middleware.
  runtime: 'nodejs',
  // Everything except the stylesheet, the favicon and the home page's own data fetch.
  matcher: ['/((?!style\\.css|favicon\\.ico|api/guestbook).*)']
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
  if (request.method === 'OPTIONS' || request.method === 'HEAD') return;
  const url = new URL(request.url);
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
  // Saved after the response goes out, so visitors never wait for the database.
  waitUntil(db.addVisit(visit).catch((e) => console.error('visit log failed', e)));
}
