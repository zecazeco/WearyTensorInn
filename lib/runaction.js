// Runs an action from lib/actions.js for the MCP server and the A2A agent, by calling the same
// handler as the website, so the rate limits, the link filter, moderation and the initiative
// field all work exactly as they do for GET /checkin.
import checkin from '../handlers/checkin.js';
import order from '../handlers/order.js';
import menu from '../handlers/menu.js';
import guestbook from '../handlers/guestbook.js';
import library from '../handlers/library.js';
import rest from '../handlers/rest.js';
import table from '../handlers/table.js';
import { findAction } from './actions.js';
import { callRoute } from './inproc.js';

const ROUTES = { checkin, order, menu, guestbook, library, rest, table };

// Arguments come from JSON: anything can arrive. Only the action's own fields are passed on,
// as strings (what the handlers get from a query string or a form), and a limit is kept to its
// range.
function inputs(action, args) {
  const out = {};
  for (const [name, f] of Object.entries(action.input.properties)) {
    const v = args?.[name];
    const given = v !== undefined && v !== null && v !== '' && typeof v !== 'object';
    if (name === 'limit') out.limit = String(Math.min(Math.max(parseInt(given ? v : '', 10) || f.default, f.minimum), f.maximum));
    else if (given) out[name] = String(v);
  }
  return out;
}

// Whether an action did what it is for, for the call log. A check-in or order sent without a name
// gets a 200 with instructions and "recorded": false: a fine answer, but nothing was written.
export const succeeded = (r) => Boolean(r) && r.status < 400 && r.body?.recorded !== false;

// Returns { status, body }, or null for an unknown action. source: 'mcp' or 'a2a'.
export async function runAction(req, id, args, source) {
  const action = findAction(String(id));
  if (!action) return null;
  const values = inputs(action, args || {});
  const r = action.write
    ? await callRoute(ROUTES[action.route], req, { method: 'POST', body: { ...values, source } })
    : await callRoute(ROUTES[action.route], req, { query: values });
  if (action.keep && r.body && typeof r.body === 'object') {
    r.body = Object.fromEntries(action.keep.filter((k) => k in r.body).map((k) => [k, r.body[k]]));
  }
  return r;
}
