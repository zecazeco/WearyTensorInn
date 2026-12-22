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
// with strict limits: https only, a host name (no IP address, no local names), port 443, no
// redirects, a 2-second timeout, 64 KB at most, and a small number of fetches per minute.
import { BlockList, isIP } from 'node:net';
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { UNVERIFIED_SIGNER } from './agents.js';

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
let fetchText = defaultFetchText;
export function setFetcher(fn) { fetchText = fn || defaultFetchText; lists.clear(); directories.clear(); }

async function defaultFetchText(url, maxBytes = MAX_BYTES) {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json, */*' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > maxBytes) throw new Error('too large');
  const text = await res.text();
  if (text.length > maxBytes) throw new Error('too large');
  return text;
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

// Operators whose verified signatures get a name of their own: host → [agent, company].
export const KNOWN_SIGNERS = {
  'chatgpt.com': ['ChatGPT Agent', 'OpenAI']
};
export const VERIFIED_SIGNER = 'Signed agent (verified)';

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
// in newer drafts, a dictionary keyed by signature label (sig1="https://x/jwks.json"). A bare
// origin means the well-known directory; a URL with a path points at the key set itself.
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
  const url = u.pathname === '/' || u.pathname === '' ? `https://${host}/.well-known/http-message-signatures-directory` : `https://${host}${u.pathname}`;
  return { host, url };
}

// JWK thumbprint (RFC 7638; RFC 8037 for OKP keys), base64url: what keyid must be.
export function jwkThumbprint(jwk) {
  const members = jwk.kty === 'OKP' ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x }
    : jwk.kty === 'EC' ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }
    : jwk.kty === 'RSA' ? { e: jwk.e, kty: jwk.kty, n: jwk.n } : null;
  if (!members) return null;
  return createHash('sha256').update(JSON.stringify(members)).digest('base64url');
}

const DIR_TTL_MS = 3600_000, DIR_RETRY_MS = 10 * 60_000, DIR_FETCHES_PER_MIN = 20;
const directories = new Map(); // url → { at, ok, promise }
let fetchWindow = 0, fetchesInWindow = 0;

function loadDirectory(url) {
  const now = Date.now();
  const hit = directories.get(url);
  if (hit && now - hit.at < (hit.ok ? DIR_TTL_MS : DIR_RETRY_MS)) return hit.promise;
  if (now - fetchWindow > 60_000) { fetchWindow = now; fetchesInWindow = 0; }
  if (fetchesInWindow >= DIR_FETCHES_PER_MIN) return Promise.resolve(null);
  fetchesInWindow++;
  if (directories.size > 200) directories.clear();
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

const MAX_SKEW_S = 60, MAX_LIFETIME_S = 24 * 3600;

// Checks a Web Bot Auth signature. headers: a Headers object or a plain object.
// Returns { ok: true, host } or { ok: false, reason }.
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
    if (params.alg && params.alg !== 'ed25519') return { ok: false, reason: 'alg' };
    if (!components.some((c) => c.name === '@authority' || c.name === '@target-uri')) return { ok: false, reason: 'authority not covered' };
    const dir = directoryUrl(get('signature-agent'), label);
    if (!dir) return { ok: false, reason: 'signature-agent' };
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
    const key = keys?.get(String(params.keyid || ''));
    if (!key) return { ok: false, reason: keys ? 'unknown keyid' : 'no keys' };
    const good = verifySignature(null, Buffer.from(lines.join('\n')), key, Buffer.from(sig[1], 'base64'));
    return good ? { ok: true, host: dir.host } : { ok: false, reason: 'bad signature' };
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
        const known = KNOWN_SIGNERS[sig.host];
        return known
          ? { agent: known[0], company: known[1], category: 'ai-assistant', verified: true, verified_by: 'web-bot-auth', signer: null }
          : { agent: VERIFIED_SIGNER, company: null, category: 'ai-assistant', verified: true, verified_by: 'web-bot-auth', signer: sig.host.slice(0, 253) };
      }
      if (who.agent === UNVERIFIED_SIGNER) return { verified: false, verified_by: 'web-bot-auth', signer: null };
    }
    const byIp = await ipVerified(who.agent, ip);
    return byIp === null ? { verified: null, verified_by: null, signer: null } : { verified: byIp, verified_by: 'ip-list', signer: null };
  } catch {
    return { verified: null, verified_by: null, signer: null };
  }
}
