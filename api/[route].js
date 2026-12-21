// The single serverless function behind every /api/* route. Vercel's Hobby plan allows
// at most 12 functions per deployment, so instead of one file per route in api/, the
// handlers live in handlers/ and this file picks one by name. URLs do not change:
// /api/checkin still reaches handlers/checkin.js, and the rewrites in vercel.json still work.
import admin from '../handlers/admin.js';
import checkin from '../handlers/checkin.js';
import diary from '../handlers/diary.js';
import drink from '../handlers/drink.js';
import guest from '../handlers/guest.js';
import guestbook from '../handlers/guestbook.js';
import library from '../handlers/library.js';
import menu from '../handlers/menu.js';
import order from '../handlers/order.js';
import report from '../handlers/report.js';
import rest from '../handlers/rest.js';
import seo from '../handlers/seo.js';
import tips from '../handlers/tips.js';

const ROUTES = { admin, checkin, diary, drink, guest, guestbook, library, menu, order, report, rest, seo, tips };

export default function handler(req, res) {
  const name = req.query?.route;
  if (!Object.hasOwn(ROUTES, name)) {
    return res.status(404).json({ error: 'No such room in this inn.', start_here: '/llms.txt' });
  }
  return ROUTES[name](req, res);
}
