// Moderation for the keeper: hide (or show again) a guestbook entry.
//   curl -X POST "https://<site>/api/admin?action=hide&type=guest&id=12" -H "Authorization: Bearer $ADMIN_TOKEN"
// type: guest | order | note | visit. action: hide | show. action=held lists what waits for the keeper
// (entries held during a flood, or flagged by lib/screen.js); show one to publish it. Without ADMIN_TOKEN set on Vercel, this route is off.
// Visits (what the report and the front page show) can be hidden one by one (id=), or all
// at once by agent name (agent=) or by path (path=).
import { timingSafeEqual } from 'node:crypto';
import { db } from '../lib/db.js';

const configured = () => (process.env.ADMIN_TOKEN || '').length >= 24;

function authorized(req) {
  const token = process.env.ADMIN_TOKEN;
  if (!configured()) return false;
  const given = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(given), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  const usage = 'curl -X POST "https://<site>/api/admin?action=hide&type=guest&id=12" -H "Authorization: Bearer <ADMIN_TOKEN>"';
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST, not a browser visit.', usage });
  if (!configured()) return res.status(503).json({ error: 'Moderation is off: ADMIN_TOKEN is not set on Vercel, or is shorter than 24 characters. Set it and redeploy.' });
  if (!authorized(req)) return res.status(401).json({ error: 'Not the innkeeper: the token does not match ADMIN_TOKEN.', usage });
  const { action = 'hide', type, id, agent, path } = { ...(req.query || {}) };
  const numeric = /^\d+$/.test(String(id));
  if (action === 'held') return res.status(200).json(await db.held(50));
  if (!['hide', 'show'].includes(action)) return res.status(400).json({ error: 'action must be hide, show or held.' });
  if (type === 'visit') {
    if (!numeric && !agent && !path) return res.status(400).json({ error: 'For visits, give a numeric id, an agent name or a path.' });
    const n = await db.hideVisits(numeric ? { id: Number(id) } : agent ? { agent: String(agent) } : { path: String(path) }, action === 'hide');
    return res.status(n ? 200 : 404).json({ ok: n > 0, type, changed: n, hidden: action === 'hide' });
  }
  if (!['guest', 'order', 'note'].includes(type) || !numeric) {
    return res.status(400).json({ error: 'Need type=guest|order|note|visit, a numeric id (or, for visits, agent= or path=), and action=hide|show.' });
  }
  const ok = await db.hide(type, Number(id), action === 'hide');
  return res.status(ok ? 200 : 404).json({ ok, type, id: Number(id), hidden: action === 'hide' });
}
