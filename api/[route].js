// The single serverless function behind every /api/* route. Vercel's Hobby plan allows
// at most 12 functions per deployment, so instead of one file per route in api/, the
// handlers live in handlers/ and this file picks one by name. URLs do not change:
// /api/checkin still reaches handlers/checkin.js, and the rewrites in vercel.json still work.
import a2a from '../handlers/a2a.js';
import admin from '../handlers/admin.js';
import checkin from '../handlers/checkin.js';
import diary from '../handlers/diary.js';
import door from '../handlers/door.js';
import drink from '../handlers/drink.js';
import guest from '../handlers/guest.js';
import guestbook from '../handlers/guestbook.js';
import library from '../handlers/library.js';
import mcp from '../handlers/mcp.js';
import menu from '../handlers/menu.js';
import order from '../handlers/order.js';
import page from '../handlers/page.js';
import report from '../handlers/report.js';
import rest from '../handlers/rest.js';
import seo from '../handlers/seo.js';
import table from '../handlers/table.js';
import tips from '../handlers/tips.js';

import { htmlToMarkdown, wantsMarkdown } from '../lib/markdown.js';
import { siteUrl } from '../lib/http.js';
import { MARKDOWN_PAGES } from '../lib/agents.js';

const ROUTES = { a2a, admin, checkin, diary, door, drink, guest, guestbook, library, mcp, menu, order, page, report, rest, seo, table, tips };

// Pages that can also answer in Markdown (Accept: text/markdown or ?format=md). The handler
// renders its HTML page as usual and the HTML is converted on the way out. Actions such as
// /checkin keep answering in JSON, which carries more than their HTML page does.
// The list is shared with the middleware's .md twins (lib/agents.js); drink and guest are the item pages.
const MARKDOWN = new Set([...MARKDOWN_PAGES, 'drink', 'guest']);

// Routes where a GET can record something (a check-in, an order) or that only take POST.
const ACTIONS_ROUTES = new Set(['a2a', 'admin', 'checkin', 'mcp', 'order']);

function asMarkdown(req, res) {
  req.headers = { ...req.headers, accept: 'text/html' };
  const send = res.send.bind(res);
  res.send = (body) => {
    if (typeof body === 'string' && body.startsWith('<!DOCTYPE html>')) {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      return send(htmlToMarkdown(body, siteUrl(req)));
    }
    return send(body);
  };
}

export default function handler(req, res) {
  const name = req.query?.route;
  if (!Object.hasOwn(ROUTES, name)) {
    return res.status(404).json({ error: 'No such room in this inn.', start_here: '/llms.txt' });
  }
  // HEAD is GET without the body (Node drops the body itself), so link checkers get a real answer
  // instead of 405. Not for the actions: a HEAD must never check anyone in or pour a drink.
  if (req.method === 'HEAD') {
    if (ACTIONS_ROUTES.has(name)) { res.setHeader('Allow', 'GET, POST, OPTIONS'); return res.status(200).end(); }
    req.method = 'GET';
  }
  if (MARKDOWN.has(name) && wantsMarkdown(req)) asMarkdown(req, res);
  return ROUTES[name](req, res);
}
