// Checks whether a visitor is who it says it is, in two ways, without storing its IP address:
//
// 1. Official IP lists. Several AI companies publish the addresses their crawlers and fetchers
//    use. A visitor whose User-Agent says "GPTBot" is checked against OpenAI's list, one that
//    says "Claude-User" against Anthropic's, and so on. The result (true or false) is kept;
//    the address is only held in memory for the comparison. Companies that publish no list
//    (Meta, for instance) give null: "could not be checked", not "fake".
//
// 2. Web Bot Auth signatures (HTTP Message Signatures, RFC 9421). An agent that signs its
//    requests names, in the Signature-Agent header, where its public keys are published. The
//    inn fetches that key directory and checks the Ed25519 signature. A valid signature from a
//    known operator gets that operator's name; a valid signature from anyone else is
//    published as "Signed agent (verified)" and the signer's host is kept privately for the
//    keeper (it is text the sender chose, so it is never put on a public page).
//
// Lists and keys are fetched lazily and cached per instance. Lists come only from the fixed
// addresses below. Key directories come from addresses the visitor chose, so they are fetched
// with strict limits: https only, a host name (no IP address, no local names) that resolves only
// to public addresses, port 443, no redirects, a 2-second timeout, 64 KB at most (counted as the
// body arrives), and a small number of fetches per minute.
import { BlockList, isIP } from 'node:net';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { KNOWN_SIGNERS, UNVERIFIED_SIGNER, VERIFIED_SIGNER } from './agents.js';

// ---- 1. official IP lists ----

// Agent name (as identify() gives it) → the list(s) its operator publishes. JSON lists are read
// for every IPv4/IPv6 prefix they contain; Anthropic's sail file (TOML) is read per service.
const ANTHROPIC_SAIL = 'https://claude.com/.well-known/sail';
export const IP_LISTS = {
  GPTBot: ['https://openai.com/gptbot.json'],
  'OAI-SearchBot': ['https://openai.com/searchbot.json'],
  'ChatGPT (user fetch)': ['https://openai.com/chatgpt-user.json'],
  ClaudeBot: [{ url: ANTHROPIC_SAIL, service: 'ClaudeBot' }, 'https://claude.com/crawling/bots.json'],
  'Claude SearchBot': [{ url: ANTHROPIC_SAIL, service: 'Claude-SearchBot' }, 'https://claude.com/crawling/bots.json'],
  'Claude (user fetch)': [{ url: ANTHROPIC_SAIL, service: 'Claude-User' }, 'https://claude.com/crawling/bots.json'],
  'Claude Agent': [{ url: ANTHROPIC_SAIL, service: 'Claude-Agent' }],
  PerplexityBot: ['https://www.perplexity.com/perplexitybot.json'],
  'Perplexity (user fetch)': ['https://www.perplexity.com/perplexity-user.json']
};

const LIST_TTL_MS = 6 * 3600_000, LIST_RETRY_MS = 10 * 60_000, FETCH_TIMEOUT_MS = 2000, MAX_BYTES = 1_000_000;
const lists = new Map(); // key → { at, ok, blocks: Map<service|'*', BlockList> }

// Tests replace the network with their own function: (url) => Promise<string>.
const defaultFetchText = (url, maxBytes) => cappedFetch(url, maxBytes);
let fetchText = defaultFetchText;
export function setFetcher(fn) { fetchText = fn || defaultFetchText; lists.clear(); directories.clear(); fetchWindow = 0; fetchesInWindow = 0; }

// Addresses a fetch must never reach: loopback, private networks, link-local (cloud metadata
// services live at 169.254.169.254), carrier-grade NAT, multicast and the like. Host names are
// checked after DNS, on the very addresses the connection uses, so a public name that points at
// 127.0.0.1 (or changes its answer between two lookups) is refused too.
const NOT_PUBLIC = new BlockList();
for (const [a, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) NOT_PUBLIC.addSubnet(a, bits, 'ipv4');
for (const [a, bits] of [['::', 127], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) NOT_PUBLIC.addSubnet(a, bits, 'ipv6');
export function isPublicAddress(address) {
  let a = String(address || '');
  // An IPv4 address written as IPv6 (::ffff:127.0.0.1, or ::ffff:7f00:1) is judged as IPv4.
  const mapped = a.match(/^::ffff:(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i);
  if (mapped) a = mapped[1] || [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255, parseInt(mapped[3], 16) >> 8, parseInt(mapped[3], 16) & 255].join('.');
  const type = isIP(a);
  if (!type) return false;
  return !NOT_PUBLIC.check(a, type === 4 ? 'ipv4' : 'ipv6');
}

// dns.lookup, keeping only answers that are public addresses (all of them must be).
function publicLookup(hostname, options, callback) {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(Object.assign(new Error(`${hostname} does not resolve to a public address`), { code: 'ENOTPUBLIC' }));
    }
    if (options?.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

// GET over https with hard limits: public addresses only, no redirects, FETCH_TIMEOUT_MS for the
// whole exchange, and at most maxBytes read. The body is counted as it arrives, so a server that
// sends no Content-Length cannot stream megabytes into memory before the size is checked.
// options.lookup and options.ca exist for the tests (a local server with its own certificate).
export function cappedFetch(url, maxBytes = MAX_BYTES, { lookup = publicLookup, ca } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' || isIP(u.hostname.replace(/^\[|\]$/g, ''))) return reject(new Error('https host names only'));
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    const req = https.get(u, { lookup, ...(ca && { ca }), headers: { accept: 'application/json, */*', 'user-agent': 'WearyTensorInn-doorman' } }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); req.destroy(); return done(reject, new Error(`HTTP ${res.statusCode}`)); }
      if (Number(res.headers['content-length'] || 0) > maxBytes) { req.destroy(); return done(reject, new Error('too large')); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(); return done(reject, new Error('too large')); }
        chunks.push(c);
      });
      res.on('end', () => done(resolve, Buffer.concat(chunks).toString('utf8')));
      res.on('error', (e) => done(reject, e));
    });
    const timer = setTimeout(() => { req.destroy(); done(reject, new Error('timeout')); }, FETCH_TIMEOUT_MS);
    req.on('error', (e) => done(reject, e));
  });
}

const PREFIX = /^([0-9a-f:.]+)(?:\/(\d{1,3}))?$/i;
function addPrefix(block, value) {
  const m = String(value).trim().match(PREFIX);
  if (!m) return false;
  const type = isIP(m[1]);
  if (!type) return false;
  const bits = m[2] === undefined ? (type === 4 ? 32 : 128) : Number(m[2]);
  try { block.addSubnet(m[1], bits, type === 4 ? 'ipv4' : 'ipv6'); return true; } catch { return false; }
}

// Every string in a JSON document that looks like an address or prefix (ipv4Prefix, ipv6Prefix...).
function blocksFromJson(text) {
  const block = new BlockList();
  let n = 0;
  const walk = (v) => {
    if (typeof v === 'string') { if (addPrefix(block, v)) n++; } else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(JSON.parse(text));
  return n ? new Map([['*', block]]) : null;
}

// Anthropic's sail file: [[prefix_sets]] (name, ipv4_prefixes, ipv6_prefixes) and [[services]]
// (name, prefix_sets). Only those fields are read; the parser understands just this shape.
export function blocksFromSail(text) {
  // Arrays may span lines: join the text again and read the values of each array key.
  const strings = (v) => [...String(v || '').matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  const joined = text.replace(/#[^\n]*/g, '');
  const sets = new Map();
  for (const m of joined.matchAll(/\[\[\s*prefix_sets\s*\]\]([\s\S]*?)(?=\[\[|$)/g)) {
    const body = m[1];
    const name = (body.match(/\bname\s*=\s*"([^"]+)"/) || [])[1];
    if (!name) continue;
    const prefixes = [...body.matchAll(/\bipv[46]_prefixes\s*=\s*\[([\s\S]*?)\]/g)].flatMap((a) => strings(a[1]));
    sets.set(name, prefixes);
  }
  const out = new Map();
  for (const m of joined.matchAll(/\[\[\s*services\s*\]\]([\s\S]*?)(?=\[\[|$)/g)) {
    const body = m[1];
    const name = (body.match(/\bname\s*=\s*"([^"]+)"/) || [])[1];
    const use = strings((body.match(/\bprefix_sets\s*=\s*\[([\s\S]*?)\]/) || [])[1]);
    if (!name) continue;
    const block = new BlockList();
    let n = 0;
    for (const s of use) for (const p of sets.get(s) || []) if (addPrefix(block, p)) n++;
    if (n) out.set(name, block);
  }
  return out.size ? out : null;
}

async function loadList(url) {
  const hit = lists.get(url);
  const now = Date.now();
  if (hit && now - hit.at < (hit.ok ? LIST_TTL_MS : LIST_RETRY_MS)) return hit.promise;
  const promise = fetchText(url)
    .then((text) => (url.endsWith('/sail') ? blocksFromSail(text) : blocksFromJson(text)))
    .catch(() => null);
  lists.set(url, { at: now, ok: true, promise });
  promise.then((blocks) => { if (!blocks) { const e = lists.get(url); if (e?.promise === promise) e.ok = false; } });
  return promise;
}

// true: the address is in the operator's list. false: the operator publishes a list and the
// address is not in it. null: no list for this agent, or it could not be fetched.
export async function ipVerified(agent, ip) {
  const sources = IP_LISTS[agent];
  const type = isIP(String(ip || ''));
  if (!sources || !type) return null;
  let checked = false;
  for (const src of sources) {
    const { url, service } = typeof src === 'string' ? { url: src, service: '*' } : src;
    const blocks = await loadList(url);
    const block = blocks?.get(service);
    if (!block) continue;
    checked = true;
    if (block.check(ip, type === 4 ? 'ipv4' : 'ipv6')) return true;
  }
  return checked ? false : null;
}

// ---- 2. Web Bot Auth ----

// Operators whose verified signatures get a name of their own: KNOWN_SIGNERS in lib/agents.js,
// which also makes their names ones the inn may publish.
export { KNOWN_SIGNERS, VERIFIED_SIGNER };

// A small parser for the RFC 8941 dictionaries these headers use. Each member keeps its raw
// text, which is what the signature base needs for @signature-params.
export function parseDictionary(value) {
  const out = new Map();
  const s = String(value || '');
  let i = 0;
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === ',') i++;
    const key = s.slice(i).match(/^[a-z*][a-z0-9_\-.*]*/);
    if (!key) break;
    i += key[0].length;
    if (s[i] !== '=') { out.set(key[0], { raw: '?1' }); continue; }
    i++;
    const start = i;
    let depth = 0, quoted = false;
    for (; i < s.length; i++) {
      const c = s[i];
      if (quoted) { if (c === '\\') i++; else if (c === '"') quoted = false; continue; }
      if (c === '"') quoted = true;
      else if (c === '(') depth++;
      else if (c === ')') depth--;
      else if (c === ',' && depth === 0) break;
    }
    out.set(key[0], { raw: s.slice(start, i).trim() });
  }
  return out;
}

// '("@authority" "signature-agent";key="sig1");created=1;keyid="x";tag="web-bot-auth"'
function parseSignatureParams(raw) {
  const m = raw.match(/^\(([^)]*)\)(.*)$/);
  if (!m) return null;
  const components = [...m[1].matchAll(/"([^"]+)"((?:;[a-z0-9_-]+(?:=(?:"[^"]*"|[^;\s]+))?)*)/gi)]
    .map((c) => ({ name: c[1].toLowerCase(), params: c[2] || '', key: (c[2].match(/;key="([^"]*)"/) || [])[1] }));
  const params = {};
  for (const p of m[2].matchAll(/;([a-z0-9_-]+)(?:=("(?:[^"\\]|\\.)*"|[^;]+))?/gi)) {
    const v = p[2] ?? '?1';
    params[p[1]] = v.startsWith('"') ? v.slice(1, -1) : /^-?\d+$/.test(v) ? Number(v) : v;
  }
  return { components, params };
}

const unquote = (s) => (String(s || '').trim().startsWith('"') ? String(s).trim().slice(1, -1) : String(s || '').trim());

// Where the signer's keys are: Signature-Agent is either a string ("https://chatgpt.com") or,
// in newer drafts, a dictionary keyed by signature label (sig1="https://x/..."). Keys are only ever
// fetched from the host's well-known directory: an origin, or the well-known path itself. A URL with
// any other path is not followed, because the fetch happens before the signature can be checked:
// following it would let anyone make the inn send a GET to an address of their choosing.
// Returns null for a value that is not a usable https host, { unsupported: true } for one that
// points somewhere other than the well-known directory (the signature cannot be checked), or
// { host, url, wellKnown: true }.
const WELL_KNOWN = '/.well-known/http-message-signatures-directory';
export function directoryUrl(signatureAgent, label) {
  const raw = String(signatureAgent || '').trim();
  if (!raw) return null;
  let value = raw;
  if (!raw.startsWith('"')) {
    const dict = parseDictionary(raw);
    value = (dict.get(label) || [...dict.values()][0])?.raw;
  }
  let u;
  try { u = new URL(unquote(value)); } catch { return null; }
  if (u.protocol !== 'https:' || u.port && u.port !== '443' || u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || /(^|\.)(localhost|local|internal|lan|home|arpa|test|invalid|example)$/.test(host)) return null;
  if (!(u.pathname === '/' || u.pathname === '' || u.pathname === WELL_KNOWN) || u.search) return { host, unsupported: true };
  return { host, url: `https://${host}${WELL_KNOWN}`, wellKnown: true };
}

// JWK thumbprint (RFC 7638; RFC 8037 for OKP keys), base64url: what keyid must be.
export function jwkThumbprint(jwk) {
  const members = jwk.kty === 'OKP' ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x }
    : jwk.kty === 'EC' ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }
    : jwk.kty === 'RSA' ? { e: jwk.e, kty: jwk.kty, n: jwk.n } : null;
  if (!members) return null;
  return createHash('sha256').update(JSON.stringify(members)).digest('base64url');
}

const DIR_TTL_MS = 3600_000, DIR_RETRY_MS = 10 * 60_000, DIR_FETCHES_PER_MIN = 20, DIR_CACHE_MAX = 200;
const directories = new Map(); // url → { at, ok, promise }
let fetchWindow = 0, fetchesInWindow = 0;
// The directories of the operators the inn knows by name. Their fetches do not count against the
// per-minute budget and their entries are never evicted, so a stream of made-up signers cannot keep
// a real ChatGPT agent from being checked.
const knownDirectory = (url) => Object.keys(KNOWN_SIGNERS).some((host) => url === `https://${host}${WELL_KNOWN}`);

// Resolves to a Map of keys, or to null when the directory could not be read (network error, bad
// JSON, no usable key, or the fetch budget for this minute is spent). null means "could not check".
function loadDirectory(url) {
  const now = Date.now();
  const hit = directories.get(url);
  if (hit && now - hit.at < (hit.ok ? DIR_TTL_MS : DIR_RETRY_MS)) return hit.promise;
  const known = knownDirectory(url);
  if (!known) {
    if (now - fetchWindow > 60_000) { fetchWindow = now; fetchesInWindow = 0; }
    if (fetchesInWindow >= DIR_FETCHES_PER_MIN) return Promise.resolve(null);
    fetchesInWindow++;
  }
  // Full: drop the oldest entries of unknown signers, never a known operator's.
  for (const key of directories.keys()) {
    if (directories.size < DIR_CACHE_MAX) break;
    if (!knownDirectory(key)) directories.delete(key);
  }
  const promise = fetchText(url, 64 * 1024).then((text) => {
    const keys = JSON.parse(text)?.keys;
    if (!Array.isArray(keys)) return null;
    const byId = new Map();
    for (const k of keys.slice(0, 20)) {
      if (k?.kty !== 'OKP' || k.crv !== 'Ed25519' || typeof k.x !== 'string') continue;
      try { byId.set(jwkThumbprint(k), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: k.x }, format: 'jwk' })); } catch {}
      if (typeof k.kid === 'string') try { byId.set(k.kid, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: k.x }, format: 'jwk' })); } catch {}
    }
    return byId.size ? byId : null;
  }).catch(() => null);
  directories.set(url, { at: now, ok: true, promise });
  promise.then((d) => { if (!d) { const e = directories.get(url); if (e?.promise === promise) e.ok = false; } });
  return promise;
}

// A signature is good for MAX_LIFETIME_S at most (created → expires), but only one made in the
// last MAX_AGE_S is accepted. The signature covers the host and the Signature-Agent header, not the
// path or the method, so a copied one could otherwise vouch for any request to the inn for a day.
// Agents sign each request as they send it, so a few minutes is plenty.
const MAX_SKEW_S = 60, MAX_LIFETIME_S = 24 * 3600, MAX_AGE_S = 300;

// Checks a Web Bot Auth signature. headers: a Headers object or a plain object.
// Returns { ok: true, host }, { ok: false, reason } for a signature that does not hold up, or
// { ok: false, unchecked: true, reason } when the inn could not check it (keys not reachable,
// fetch budget spent, keys published somewhere other than the well-known directory).
export async function verifyWebBotAuth(headers, authority, now = Date.now()) {
  const get = (h) => String((typeof headers?.get === 'function' ? headers.get(h) : headers?.[h]) || '');
  const inputs = parseDictionary(get('signature-input'));
  const sigs = parseDictionary(get('signature'));
  for (const [label, { raw }] of inputs) {
    const parsed = parseSignatureParams(raw);
    if (!parsed || parsed.params.tag !== 'web-bot-auth') continue;
    const { components, params } = parsed;
    const sigRaw = sigs.get(label)?.raw || '';
    const sig = sigRaw.match(/^:([A-Za-z0-9+/=]+):$/);
    if (!sig) return { ok: false, reason: 'no signature' };
    const t = Math.floor(now / 1000);
    if (typeof params.created !== 'number' || params.created > t + MAX_SKEW_S) return { ok: false, reason: 'created' };
    if (typeof params.expires !== 'number' || params.expires < t - MAX_SKEW_S || params.expires - params.created > MAX_LIFETIME_S) return { ok: false, reason: 'expires' };
    if (params.created < t - MAX_AGE_S) return { ok: false, reason: 'created too long ago' };
    if (params.alg && params.alg !== 'ed25519') return { ok: false, reason: 'alg' };
    if (!components.some((c) => c.name === '@authority' || c.name === '@target-uri')) return { ok: false, reason: 'authority not covered' };
    // The header that says whose keys to use must itself be signed (as the Web Bot Auth drafts require).
    if (get('signature-agent') && !components.some((c) => c.name === 'signature-agent')) return { ok: false, reason: 'signature-agent not covered' };
    const dir = directoryUrl(get('signature-agent'), label);
    if (!dir) return { ok: false, reason: 'signature-agent' };
    if (dir.unsupported) return { ok: false, unchecked: true, reason: 'keys not in the well-known directory' };
    // The signature base (RFC 9421, section 2.5). Only the components agents use are supported.
    const lines = [];
    for (const c of components) {
      let value;
      if (c.name === '@authority') value = String(authority || get('host')).toLowerCase();
      else if (c.name === '@target-uri') return { ok: false, reason: 'target-uri unsupported' };
      else if (c.name.startsWith('@')) return { ok: false, reason: 'component ' + c.name };
      else if (c.key) {
        const member = parseDictionary(get(c.name)).get(c.key);
        if (!member) return { ok: false, reason: 'missing ' + c.name };
        value = member.raw;
      } else {
        value = get(c.name).trim();
        if (!value && !(typeof headers?.has === 'function' ? headers.has(c.name) : c.name in (headers || {}))) return { ok: false, reason: 'missing ' + c.name };
      }
      lines.push(`"${c.name}"${c.params}: ${value}`);
    }
    lines.push(`"@signature-params": ${raw}`);
    const keys = await loadDirectory(dir.url);
    if (!keys) return { ok: false, unchecked: true, reason: 'no keys' };
    const key = keys.get(String(params.keyid || ''));
    if (!key) return { ok: false, reason: 'unknown keyid' };
    const good = verifySignature(null, Buffer.from(lines.join('\n')), key, Buffer.from(sig[1], 'base64'));
    return good ? { ok: true, host: dir.host, wellKnown: dir.wellKnown } : { ok: false, reason: 'bad signature' };
  }
  return { ok: false, reason: 'no web-bot-auth signature' };
}

// ---- both together ----

// who: the result of identify(). Returns the fields to store with a visit, a check-in or an
// order: the (possibly upgraded) agent name, company and category, `verified` (true, false or
// null) and `verified_by` ('ip-list' or 'web-bot-auth'), plus `signer`, the private host of a
// verified signer the inn does not know. Never throws: a failed check is just "unverified".
export async function verifyVisitor(who, headers, { ip, authority } = {}) {
  try {
    if (who.signed) {
      const sig = await verifyWebBotAuth(headers, authority);
      if (sig.ok) {
        // Keys only ever come from the signer's well-known directory (see directoryUrl()).
        const known = KNOWN_SIGNERS[sig.host];
        return known
          ? { agent: known[0], company: known[1], category: `ai-${known[2]}`, verified: true, verified_by: 'web-bot-auth', signer: null }
          : { agent: VERIFIED_SIGNER, company: null, category: 'ai-assistant', verified: true, verified_by: 'web-bot-auth', signer: sig.host.slice(0, 253) };
      }
      // A signature the inn could not check (its keys were out of reach) is not a bad signature.
      if (who.agent === UNVERIFIED_SIGNER) return sig.unchecked ? { verified: null, verified_by: null, signer: null } : { verified: false, verified_by: 'web-bot-auth', signer: null };
    }
    const byIp = await ipVerified(who.agent, ip);
    return byIp === null ? { verified: null, verified_by: null, signer: null } : { verified: byIp, verified_by: 'ip-list', signer: null };
  } catch {
    return { verified: null, verified_by: null, signer: null };
  }
}
