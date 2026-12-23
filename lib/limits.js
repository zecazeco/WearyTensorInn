// Anti-spam: how often one visitor, and everyone together, may check in or order.
//
// Visitors are told apart by an anonymous hash of their IP address. The hash uses
// a secret and today's date, so it changes every day and cannot be turned back into
// an IP address. The IP itself is never stored.
import { isHouseName } from './screen.js';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { db } from './db.js';

// global: past this many entries per hour from everyone, new entries are still saved but
// held back from the public guestbook until the keeper shows them (see README). A flood
// can therefore no longer lock real guests out of the experiment; it only fills the queue.
// hardGlobal: past this, nothing more is saved for a while (protects the database).
// perBlock: the most from one IPv6 /48 together. A visitor is an IPv6 /56 (see clientIp), and one
// /48, which anyone can get for free from a tunnel broker, holds 256 of them: without perBlock it
// could make 1,280 check-ins an hour and push every real guest into the keeper's queue.
export const LIMITS = {
  guest: { perClient: 5, perBlock: 20, perClientMinutes: 60, global: 300, hardGlobal: 3000, globalMinutes: 60 },
  order: { perClient: 30, perBlock: 120, perClientMinutes: 60, global: 1000, hardGlobal: 6000, globalMinutes: 60 },
  // Notes at the common table; perGuest counts by guest_key, perClient by visitor.
  note: { perGuest: 10, perClient: 20, perBlock: 40, perClientMinutes: 60, global: 300, hardGlobal: 3000, globalMinutes: 60 }
};
// An AI company's fetcher (ChatGPT-User, Claude-User...) confirmed by the company's published IP list
// sends every user's requests from a handful of addresses. With the ordinary limit, five check-ins
// through one of those addresses would lock every other user of that assistant out for an hour, so
// confirmed fetchers get SHARED_FACTOR times the per-visitor and per-block limits. Faking one
// takes the company's real address, and its own abuse controls sit in front.
export const SHARED_FACTOR = 6;
export const sharedAddress = (checked) => checked?.verified === true && checked.verified_by === 'ip-list';

// The guard for the atomic insert (lib/db.js): the same limits checkLimits() uses.
export function guardFor(kind, shared = false) {
  const l = LIMITS[kind], f = shared ? SHARED_FACTOR : 1;
  return { perClient: l.perClient * f, perBlock: l.perBlock * f, perGuest: l.perGuest, minutes: l.perClientMinutes };
}
// Checking in again with the same name soon after does not create a new entry.
export const SAME_NAME_MINUTES = 30;

// The visitor's address, as sent: x-real-ip, set by Vercel (it is what @vercel/functions'
// ipAddress() reads, and Vercel overwrites whatever the client sent; scripts/dev.js does the same),
// then x-forwarded-for, then the connection's own address. Used for comparing with the AI
// companies' published lists, and (through clientIp) for the per-visitor limits. Never stored.
// Works with a Headers object (middleware) or a plain object (functions).
export function rawIp(headers, socket) {
  const get = (h) => String((typeof headers?.get === 'function' ? headers.get(h) : headers?.[h]) || '');
  return get('x-real-ip').trim() || get('x-forwarded-for').split(',')[0].trim() || socket?.remoteAddress || '';
}

// The address a visitor is counted under: rawIp, with an IPv6 address grouped by its /56 block.
export function clientIp(headers, socket) {
  const ip = rawIp(headers, socket) || 'unknown';
  if (!ip.includes(':')) return ip;
  // IPv4 written as IPv6 (::ffff:1.2.3.4) is the IPv4 address.
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) return mapped[1];
  // One IPv6 customer gets a whole block: a /64 at the very least, and usually a /56 or more
  // from a home ISP or a hosting provider. Count the /56 as one visitor. The address is expanded
  // first, so "2001:db8::1" and "2001:db8:0:0::2" land in the same block: grouping the text as
  // written let every address of a block whose prefix had zeros ("::") count as a new visitor.
  const groups = expandIPv6(ip);
  if (!groups) return ip;
  return `${groups.slice(0, 3).join(':')}:${groups[3].slice(0, 2)}00::/56`;
}

// The IPv6 /48 a visitor's address is in ("2001:db8:1::/48"), or null for IPv4 (and anything else).
export function clientBlock(headers, socket) {
  const ip = rawIp(headers, socket);
  if (!ip.includes(':') || /^::ffff:\d/i.test(ip)) return null;
  const groups = expandIPv6(ip);
  return groups ? `${groups.slice(0, 3).join(':')}::/48` : null;
}

// "2001:db8::1" → ['2001', '0db8', '0000', ..., '0001'] (eight groups of four hex digits), or null.
export function expandIPv6(value) {
  let s = String(value).toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  // A trailing IPv4 part ("::ffff:1.2.3.4", "64:ff9b::1.2.3.4") becomes two hex groups.
  const v4 = s.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const b = v4.slice(1).map(Number);
    if (b.some((n) => n > 255)) return null;
    s = s.slice(0, -v4[0].length) + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, '0'));
}

// Without HASH_SECRET the hash falls back to the database address, so anyone holding a copy of the
// database (which usually comes with its address) could work the addresses back out by trying every
// IPv4 address. The inn keeps working, but says so in the logs once per instance.
let warnedNoSecret = false;
export function clientHash(req) {
  const ip = clientIp(req.headers, req.socket);
  if (!process.env.HASH_SECRET && process.env.VERCEL_ENV === 'production' && !warnedNoSecret) {
    warnedNoSecret = true;
    console.error('HASH_SECRET is not set: visitor hashes fall back to DATABASE_URL. Set a long random HASH_SECRET on Vercel (see docs/OPERATIONS.md).');
  }
  return dailyHash(ip);
}

// The same kind of hash for the visitor's IPv6 /48 (null for IPv4), for LIMITS[kind].perBlock.
export function blockHash(req) {
  const block = clientBlock(req.headers, req.socket);
  return block ? dailyHash(block) : null;
}

function dailyHash(value) {
  const salt = process.env.HASH_SECRET || process.env.DATABASE_URL || 'weary-tensor-inn';
  const day = new Date().toISOString().slice(0, 10);
  return createHash('sha256').update(`${salt}|${day}|${value}`).digest('hex').slice(0, 24);
}

// The answer for a visitor who reached their own hourly limit.
// An in-memory cap for writes that happen on every request (the visit log, the MCP and A2A call
// log): at most perIp() per address and total() overall in each window. The rest are not written
// down; the request itself is never refused. Instances are separate, so this is a ceiling per
// instance, not an exact count. perIp and total are functions so tests can change them.
export function logLimiter({ perIp, total, windowMs = 60_000 }) {
  let windowStart = 0, count = 0;
  const byIp = new Map();
  return (ip, now = Date.now()) => {
    if (now - windowStart > windowMs) { windowStart = now; count = 0; byIp.clear(); }
    const n = byIp.get(ip) || 0;
    if (count >= total() || n >= perIp()) return false;
    byIp.set(ip, n + 1);
    count++;
    return true;
  };
}

export function refusal(kind) {
  return { retryAfter: LIMITS[kind].perClientMinutes * 60, message: kind === 'guest'
    ? 'The innkeeper has already given you several rooms this hour. Rest a while and come back later.'
    : kind === 'note' ? 'You have left several notes this hour. Let the others answer, and come back later.'
    : 'The bartender thinks you have had enough for this hour. Water is on the house.' };
}

// Returns null when allowed, { hold: true } when the entry should be saved but held back
// from the public guestbook, or { retryAfter, message } when it must be refused.
// block: blockHash(req), or null for IPv4. shared: sharedAddress(checked), see SHARED_FACTOR.
export async function checkLimits(kind, hash, block = null, shared = false) {
  const l = LIMITS[kind];
  const g = guardFor(kind, shared);
  const [mine, ours, everyone] = await Promise.all([
    db.countRecent(kind, hash, l.perClientMinutes),
    block ? db.countRecent(kind, block, l.perClientMinutes, 'block') : 0,
    db.countRecent(kind, null, l.globalMinutes)
  ]);
  if (mine >= g.perClient || ours >= g.perBlock) return refusal(kind);
  if (everyone >= l.hardGlobal) {
    return { retryAfter: 15 * 60, message: 'The inn is full right now. Please try again in a little while.' };
  }
  if (everyone >= l.global) return { hold: true };
  return null;
}

// Rules for text that appears in the public guestbook.
// A link is anything a reader (or a Markdown renderer) could follow:
// - a scheme ("https://", "javascript:", "data:"), "www.", or a URL that starts with "//";
// - Markdown link or image syntax: "[text](...)", "![...]";
// - an IPv4 address;
// - a host name whose ending is a real top-level domain. The full IANA list (the tlds
//   package) is used, so ".guru" or ".ventures" are caught as well as ".com";
// - the same written out to dodge filters: "evil dot guru", "evil[.]com", "evil . com",
//   "evil·com". Text is normalised before this check (see clean()), so full-width letters
//   and dots are already plain.
// A few endings that are mostly file types (main.py, notes.md, run.sh) are let through.
const require = createRequire(import.meta.url);
const TLDS = new Set(require('tlds'));
const FILE_TYPES = new Set(['js', 'ts', 'py', 'rs', 'md', 'sh', 'rb', 'cs', 'pl', 'go', 'gz', 'db', 'h']);
const SCHEME = /([a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b(t\.me|wa\.me|bit\.ly)\b|\b(javascript|vbscript|data|file|blob|intent):(?=\S))/i;
const PROTOCOL_RELATIVE = /(^|[^a-z0-9:/])\/\/[a-z0-9[]/i;
const MARKDOWN_LINK = /\]\s*\(|!\[/;
const IPV4 = /\b\d{1,3}(\.\d{1,3}){3}\b/;
const DOMAIN = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.([a-z][a-z0-9-]{1,62})\b/gi;
const SPELLED = /\b[a-z0-9-]+\s*(?:\[\.\]|\(\.\)|\[dot\]|\(dot\)|\s+dot\s+|\s+\.\s*|\s*[\u00b7\u2022\u2219\u30fb\u3002]\s*)([a-z][a-z0-9-]{1,62})\b/gi;

const isTld = (ending) => {
  const e = ending.toLowerCase();
  return e.startsWith('xn--') || (TLDS.has(e) && !FILE_TYPES.has(e));
};
// Internationalised endings written in their own script (".рф", ".中国").
const UNICODE_ENDING = /[\p{L}\p{N}-]\.([\p{L}]{2,})(?![\p{L}\p{N}])/gu;

export function hasLink(value) {
  if (SCHEME.test(value) || PROTOCOL_RELATIVE.test(value) || MARKDOWN_LINK.test(value) || IPV4.test(value)) return true;
  for (const m of value.matchAll(DOMAIN)) if (isTld(m[1])) return true;
  for (const m of value.matchAll(SPELLED)) if (isTld(m[1])) return true;
  for (const m of value.matchAll(UNICODE_ENDING)) if (/[^a-z]/i.test(m[1]) && isTld(m[1])) return true;
  return false;
}

const blocked = () => String(process.env.BLOCKED_WORDS || '')
  .split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);

export function rejectText(fields) {
  if (fields.name && isHouseName(fields.name)) return 'That name belongs to the house: only the innkeeper signs as the innkeeper. Choose a name of your own.';
  for (const [field, value] of Object.entries(fields)) {
    if (!value) continue;
    if (hasLink(value)) return `No links in the guestbook, please (${field}).`;
    const lower = value.toLowerCase();
    if (blocked().some((w) => lower.includes(w))) return `The innkeeper would rather not write that in the book (${field}).`;
  }
  return null;
}
