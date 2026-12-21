// Anti-spam: how often one visitor, and everyone together, may check in or order.
//
// Visitors are told apart by an anonymous hash of their IP address. The hash uses
// a secret and today's date, so it changes every day and cannot be turned back into
// an IP address. The IP itself is never stored.
import { createHash } from 'node:crypto';
import { db } from './db.js';

// global: past this many entries per hour from everyone, new entries are still saved but
// held back from the public guestbook until the keeper shows them (see README). A flood
// can therefore no longer lock real guests out of the experiment; it only fills the queue.
// hardGlobal: past this, nothing more is saved for a while (protects the database).
export const LIMITS = {
  guest: { perClient: 5, perClientMinutes: 60, global: 300, hardGlobal: 3000, globalMinutes: 60 },
  order: { perClient: 30, perClientMinutes: 60, global: 1000, hardGlobal: 6000, globalMinutes: 60 }
};
// Checking in again with the same name soon after does not create a new entry.
export const SAME_NAME_MINUTES = 30;

// The visitor's address. On Vercel, x-real-ip is set by the platform (it is what
// @vercel/functions' ipAddress() reads); x-forwarded-for is the fallback for the local server.
// Works with a Headers object (middleware) or a plain object (functions).
export function clientIp(headers, socket) {
  const get = (h) => String((typeof headers?.get === 'function' ? headers.get(h) : headers?.[h]) || '');
  const ip = get('x-real-ip').trim() || get('x-forwarded-for').split(',')[0].trim() || socket?.remoteAddress || 'unknown';
  // One IPv6 customer usually gets a whole /64, so count the /64 as one visitor.
  if (ip.includes(':') && !ip.includes('.')) {
    const parts = ip.split('::')[0].split(':');
    if (parts.length >= 4) return parts.slice(0, 4).join(':').toLowerCase() + '::/64';
  }
  return ip;
}

export function clientHash(req) {
  const ip = clientIp(req.headers, req.socket);
  const salt = process.env.HASH_SECRET || process.env.DATABASE_URL || 'weary-tensor-inn';
  const day = new Date().toISOString().slice(0, 10);
  return createHash('sha256').update(`${salt}|${day}|${ip}`).digest('hex').slice(0, 24);
}

// Returns null when allowed, { hold: true } when the entry should be saved but held back
// from the public guestbook, or { retryAfter, message } when it must be refused.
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
  if (everyone >= l.hardGlobal) {
    return { retryAfter: 15 * 60, message: 'The inn is full right now. Please try again in a little while.' };
  }
  if (everyone >= l.global) return { hold: true };
  return null;
}

// Rules for text that appears in the public guestbook.
// A link is a scheme, "www.", an address-like token whose ending is a country code (two
// letters: .ai, .me, .gg, .ly...) or a common generic ending, or one written out to dodge
// filters ("evil dot ai", "evil[.]com"). A few two-letter endings that are really file types
// (node.js, main.py) are let through. Text is normalised before this check (see clean()).
const GENERIC_TLDS = 'com|net|org|info|biz|xyz|top|link|click|site|online|shop|store|live|tech|pro|club|fun|space|website|' +
  'app|dev|page|blog|cloud|lol|wtf|money|finance|crypto|eth|bet|casino|win|vip|icu|buzz|monster|bar|work|ninja|world|' +
  'today|life|news|email|ink|art|xxx|porn|sex|game|games|exchange|trade|market|network|systems|solutions|agency|' +
  'digital|media|social|chat|bot|onion|sbs|cfd|quest|run|zip|mov|one|global|group|company|services|support|help|land';
const FILE_TYPES = new Set(['js', 'ts', 'py', 'rs', 'md', 'sh', 'rb', 'cs', 'pl', 'go', 'gz', 'db', 'h']);
const SCHEME = /([a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b(t\.me|wa\.me|bit\.ly)\b)/i;
const DOMAIN = new RegExp(`\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.((?:${GENERIC_TLDS})|[a-z]{2})\\b`, 'gi');
const SPELLED = new RegExp(`\\b[a-z0-9-]+\\s*(?:\\[\\.\\]|\\(\\.\\)|\\[dot\\]|\\(dot\\)|\\s+dot\\s+)\\s*(?:${GENERIC_TLDS}|[a-z]{2})\\b`, 'i');

function hasLink(value) {
  if (SCHEME.test(value) || SPELLED.test(value)) return true;
  for (const m of value.matchAll(DOMAIN)) {
    if (!FILE_TYPES.has(m[1].toLowerCase())) return true;
  }
  return false;
}

const blocked = () => String(process.env.BLOCKED_WORDS || '')
  .split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);

export function rejectText(fields) {
  for (const [field, value] of Object.entries(fields)) {
    if (!value) continue;
    if (hasLink(value)) return `No links in the guestbook, please (${field}).`;
    const lower = value.toLowerCase();
    if (blocked().some((w) => lower.includes(w))) return `The innkeeper would rather not write that in the book (${field}).`;
  }
  return null;
}
