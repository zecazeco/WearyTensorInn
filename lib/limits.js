// Anti-spam: how often one visitor, and everyone together, may check in or order.
//
// Visitors are told apart by an anonymous hash of their IP address. The hash uses
// a secret and today's date, so it changes every day and cannot be turned back into
// an IP address. The IP itself is never stored.
import { createHash } from 'node:crypto';
import { db } from './db.js';

export const LIMITS = {
  guest: { perClient: 5, perClientMinutes: 60, global: 300, globalMinutes: 60 },
  order: { perClient: 30, perClientMinutes: 60, global: 1000, globalMinutes: 60 }
};
// Checking in again with the same name soon after does not create a new entry.
export const SAME_NAME_MINUTES = 30;

export function clientHash(req) {
  const fwd = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || req.headers?.['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
  const salt = process.env.HASH_SECRET || process.env.DATABASE_URL || 'weary-tensor-inn';
  const day = new Date().toISOString().slice(0, 10);
  return createHash('sha256').update(`${salt}|${day}|${ip}`).digest('hex').slice(0, 24);
}

// Returns null when allowed, or { status, body, retryAfter } when not.
export async function checkLimits(kind, hash) {
  const l = LIMITS[kind];
  const [mine, everyone] = await Promise.all([
    db.countRecent(kind, hash, l.perClientMinutes),
    db.countRecent(kind, null, l.globalMinutes)
  ]);
  if (mine >= l.perClient) {
    return { retryAfter: l.perClientMinutes * 60, message: kind === 'guest'
      ? 'The innkeeper has already given you several rooms this hour. Rest a while and come back later.'
      : 'The bartender thinks you have had enough for this hour. Water is on the house.' };
  }
  if (everyone >= l.global) {
    return { retryAfter: 15 * 60, message: 'The inn is full right now. Please try again in a little while.' };
  }
  return null;
}

// Rules for text that appears in the public guestbook.
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|xyz|ru|cn|top|link|click|ly)\b)/i;
const blocked = () => String(process.env.BLOCKED_WORDS || '')
  .split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);

export function rejectText(fields) {
  for (const [field, value] of Object.entries(fields)) {
    if (!value) continue;
    if (LINK.test(value)) return `No links in the guestbook, please (${field}).`;
    const lower = value.toLowerCase();
    if (blocked().some((w) => lower.includes(w))) return `The innkeeper would rather not write that in the book (${field}).`;
  }
  return null;
}
