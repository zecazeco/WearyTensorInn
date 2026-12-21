// Shared by the MCP server (handlers/mcp.js) and the A2A endpoint (handlers/a2a.js): both run
// the website's own handlers, so the rate limits, the link filter, moderation and the
// initiative field work exactly as they do for GET /checkin.
import { siteUrl } from './http.js';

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
