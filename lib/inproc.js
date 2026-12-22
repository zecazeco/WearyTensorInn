// Shared by the MCP server (handlers/mcp.js) and the A2A endpoint (handlers/a2a.js): both run
// the website's own handlers, so the rate limits, the link filter, moderation and the
// initiative field work exactly as they do for GET /checkin.
import { waitUntil } from '@vercel/functions';
import { db } from './db.js';
import { identify } from './agents.js';
import { siteUrl } from './http.js';
import { clientIp } from './limits.js';

// Run one of the website's handlers in memory and return { status, body }.
export function callRoute(route, req, { method = 'GET', query = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    let status = 200;
    const headers = { ...req.headers, accept: 'application/json' };
    // The Origin was checked once, for the whole request (see allowedOrigin). Browser markers are
    // dropped so the website's own rules for browsers (the one-click form, the cross-site
    // refusal) do not apply a second time to a tool call.
    for (const h of ['content-length', 'origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user']) delete headers[h];
    const res = {
      setHeader() {}, getHeader() {},
      status(code) { status = code; return res; },
      json(obj) { resolve({ status, body: obj }); return res; },
      send(b) { resolve({ status, body: typeof b === 'string' ? b : JSON.stringify(b) }); return res; },
      end() { resolve({ status, body: null }); return res; }
    };
    Promise.resolve(route({ method, headers, query, body, socket: req.socket }, res)).catch(reject);
  });
}

// The MCP spec asks servers to check the Origin header; the A2A endpoint follows the same rule.
// Clients that are not browsers send none and are always welcome. A browser page may call
// these endpoints only from the inn itself, from localhost (the MCP Inspector and other local
// tools), or from an origin listed in MCP_ALLOWED_ORIGINS (comma separated). Anything else
// could use a visitor's browser to check in on their behalf.
export function allowedOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  let u;
  try { u = new URL(origin); } catch { return false; }
  if (['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
  if (u.host === String(req.headers?.host || '') || u.host === new URL(siteUrl(req)).host) return true;
  const extra = String(process.env.MCP_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  return extra.includes(u.origin);
}

// ---- what MCP and A2A clients do ----
// Each JSON-RPC message is written down: protocol, method and tool (only names from fixed lists,
// anything else becomes "other", so nobody can publish a word of their choosing), whether a tool
// call succeeded, and who the doorman thinks sent it. The client's own description (MCP
// initialize's clientInfo) is kept privately for the keeper and wiped after 30 days. Like the
// visit log, each instance writes at most PER_IP calls per address and TOTAL calls overall per
// minute, after the response has gone out.
const WINDOW_MS = 60_000, PER_IP = 60, TOTAL = 600;
let windowStart = 0, total = 0;
const perIp = new Map();
function shouldLogCall(ip, now = Date.now()) {
  if (now - windowStart > WINDOW_MS) { windowStart = now; total = 0; perIp.clear(); }
  const n = perIp.get(ip) || 0;
  if (total >= TOTAL || n >= PER_IP) return false;
  perIp.set(ip, n + 1);
  total++;
  return true;
}

export function logCall(req, call) {
  if (!shouldLogCall(clientIp(req.headers, req.socket))) return;
  const who = identify(req.headers);
  const clean = (s) => (s == null ? null : String(s).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120));
  waitUntil(db.addProtocolCall({
    protocol: call.protocol, method: call.method, tool: call.tool ?? null, ok: call.ok ?? null,
    client_raw: clean(call.client), agent: who.agent, category: who.category
  }).catch((e) => console.error('call log failed', e)));
}
