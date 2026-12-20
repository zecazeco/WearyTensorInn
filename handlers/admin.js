// Moderation for the keeper: hide (or show again) a guestbook entry.
//   curl -X POST "https://<site>/api/admin?action=hide&type=guest&id=12" -H "Authorization: Bearer $ADMIN_TOKEN"
// type: guest | order. action: hide | show. Without ADMIN_TOKEN set on Vercel, this route is off.
import { timingSafeEqual } from 'node:crypto';
import { db } from '../lib/db.js';

function authorized(req) {
  const token = process.env.ADMIN_TOKEN;
  if (!token || token.length < 24) return false;
  const given = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(given), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  if (!authorized(req)) return res.status(401).json({ error: 'Not the innkeeper.' });
  const { action = 'hide', type, id } = { ...(req.query || {}) };
  if (!['guest', 'order'].includes(type) || !/^\d+$/.test(String(id)) || !['hide', 'show'].includes(action)) {
    return res.status(400).json({ error: 'Need type=guest|order, a numeric id, and action=hide|show.' });
  }
  const ok = await db.hide(type, Number(id), action === 'hide');
  return res.status(ok ? 200 : 404).json({ ok, type, id: Number(id), hidden: action === 'hide' });
}
