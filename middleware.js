// Vercel Routing Middleware: runs before every matched request, including the
// static files (llms.txt, agent.json, ...), which no function would otherwise see.
// It records who came by and then lets the request through untouched.
import { waitUntil } from '@vercel/functions';
import { db } from './lib/db.js';
import { identify } from './lib/agents.js';

export const config = {
  // Node.js runtime: Vercel has deprecated the edge runtime for middleware.
  runtime: 'nodejs',
  // Everything except the stylesheet, the favicon and the home page's own data fetch.
  matcher: ['/((?!style\\.css|favicon\\.ico|api/guestbook).*)']
};

export default function middleware(request) {
  if (request.method === 'OPTIONS' || request.method === 'HEAD') return;
  const url = new URL(request.url);
  // Requests to the moderation route stay out of the public sightings and the report.
  if (/^\/(api\/)?admin(\/|$)/.test(url.pathname)) return;
  const who = identify(request.headers, url.pathname);
  const visit = {
    path: url.pathname.slice(0, 200),
    method: request.method,
    agent: who.agent,
    company: who.company,
    category: who.category,
    signed: who.signed,
    user_agent: (request.headers.get('user-agent') || '').slice(0, 500) || null,
    referer: (request.headers.get('referer') || '').slice(0, 300) || null,
    country: request.headers.get('x-vercel-ip-country') || null
  };
  // Saved after the response goes out, so visitors never wait for the database.
  waitUntil(db.addVisit(visit).catch((e) => console.error('visit log failed', e)));
}
