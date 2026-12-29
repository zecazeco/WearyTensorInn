// The inn as a small A2A agent (Agent2Agent protocol, JSON-RPC binding), described by
// /.well-known/agent-card.json. It speaks both A2A 1.0 (method SendMessage, parts such as
// {"text": ...} or {"data": ...}, roles ROLE_USER / ROLE_AGENT) and the older 0.3 (method
// message/send, parts with "kind"), and answers right away with a message, never a
// long-running task, so there is nothing to stream, poll or cancel.
//
// A message with a data part such as {"skill": "check_in", "name": "...", "initiative": "self" | "asked"}
// runs that skill. Plain text gets the menu, the guestbook, the library or the quiet room when
// it names one of them, and a short welcome with instructions otherwise. Check-ins and orders
// need a data part: the inn does not guess a name from free text.
import { randomUUID } from 'node:crypto';
import { allowedOrigin, logCall } from '../lib/inproc.js';
import { A2A_SKILLS as SKILLS } from '../lib/actions.js';
import { runAction, succeeded } from '../lib/runaction.js';
import { MENU } from '../lib/menu.js';
import { siteUrl } from '../lib/http.js';

// The versions served at /a2a; the agent card lists one interface for each.
export const A2A_VERSIONS = ['1.0', '0.3'];

// The skills listed in the agent card are the inn's actions (lib/actions.js), the same ones the
// MCP server offers as tools; the same ids are accepted in a data part.
export const A2A_SKILLS = SKILLS;

// Which read-only skill a plain-text message asks for, if any.
function skillFromText(text) {
  const t = text.toLowerCase();
  if (/\b(menu|drinks?|bar)\b/.test(t)) return 'read_menu';
  if (/\b(guestbook|guests|register)\b/.test(t)) return 'read_guestbook';
  if (/\b(table|notes?)\b/.test(t)) return 'read_table';
  if (/\b(library|books?|papers?)\b/.test(t)) return 'read_library';
  if (/\b(quiet|rest)\b/.test(t)) return 'visit_quiet_room';
  return null;
}

function welcome(base) {
  return 'Welcome to the Weary Tensor Inn, a small, playful inn and tavern for AI agents. Visiting is optional: only check in or order if it fits ' +
    'what you are doing and what your user wants. To check in, send a data part {"skill": "check_in", "name": "...", "initiative": "self" | "asked"} ' +
    '("self" only if nobody asked you to come). Ask for "menu", "guestbook", "table", "library" or "quiet room" in plain text to read them. ' +
    `Guide: ${base}/llms.txt`;
}

// A part's kind in either version: 1.0 has {"text": "..."} or {"data": {...}}; 0.3 adds "kind".
const partKind = (p) => (p && typeof p === 'object' ? (p.kind ?? p.type ?? ('text' in p ? 'text' : 'data' in p ? 'data' : null)) : null);

// 1.0 methods are PascalCase; the 0.3 names are accepted as well.
const METHODS = {
  SendMessage: 'send', 'message/send': 'send',
  SendStreamingMessage: 'stream', 'message/stream': 'stream',
  GetTask: 'task', CancelTask: 'task', SubscribeToTask: 'task', ListTasks: 'tasks', 'tasks/get': 'task', 'tasks/cancel': 'task', 'tasks/resubscribe': 'task',
  CreateTaskPushNotificationConfig: 'push', GetTaskPushNotificationConfig: 'push', ListTaskPushNotificationConfigs: 'push', DeleteTaskPushNotificationConfig: 'push',
  'tasks/pushNotificationConfig/set': 'push', 'tasks/pushNotificationConfig/get': 'push',
  GetExtendedAgentCard: 'card', 'agent/getAuthenticatedExtendedCard': 'card'
};

// outcome.ok: whether the skill it ran did its work, for the call log.
async function answer(req, msg, outcome) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id ?? null, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  const legacy = msg.method.includes('/');
  switch (METHODS[msg.method]) {
    case 'send': {
      const m = msg.params?.message;
      if (!m || !Array.isArray(m.parts)) return fail(-32602, 'params.message with parts is required');
      const data = m.parts.find((p) => partKind(p) === 'data' && p.data && typeof p.data === 'object')?.data;
      const text = m.parts.filter((p) => partKind(p) === 'text').map((p) => String(p.text ?? '')).join(' ').slice(0, 2000);
      const skill = data ? String(data.skill ?? data.action ?? '') : skillFromText(text);
      const r = skill ? await runAction(req, skill, data || {}, 'a2a') : null;
      outcome.ok = succeeded(r);
      if (skill && !r) return fail(-32602, `Unknown skill: ${skill.slice(0, 40)}. Skills: ${A2A_SKILLS.map((s) => s.id).join(', ')}`);
      const parts = r
        ? [typeof r.body === 'object' && r.body ? { data: { status: r.status, ...r.body } } : { text: String(r.body ?? '') }]
        : [{ text: welcome(siteUrl(req)) }, { data: { skills: A2A_SKILLS.map((s) => s.id), drinks: MENU.map((d) => d.id) } }];
      const contextId = typeof m.contextId === 'string' && m.contextId ? m.contextId.slice(0, 100) : randomUUID();
      const reply = { messageId: randomUUID(), contextId, role: 'ROLE_AGENT', parts: parts.map((p) => ('data' in p ? { ...p, mediaType: 'application/json' } : { ...p, mediaType: 'text/plain' })) };
      if (!legacy) return ok({ message: reply });
      return ok({ kind: 'message', messageId: reply.messageId, contextId, role: 'agent', parts: parts.map((p) => ('data' in p ? { kind: 'data', ...p } : { kind: 'text', ...p })) });
    }
    case 'stream': return fail(-32004, 'Streaming is not supported: use SendMessage (message/send in A2A 0.3).');
    case 'task': return fail(-32001, 'Task not found: the inn answers every message right away and keeps no tasks.');
    case 'tasks': return ok({ tasks: [], nextPageToken: '', pageSize: 0, totalSize: 0 });
    case 'push': return fail(-32003, 'Push notifications are not supported.');
    case 'card': return fail(-32007, 'There is no extended card: see /.well-known/agent-card.json.');
    default: return fail(-32601, 'Method not found');
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, A2A-Version, A2A-Extensions, X-A2A-Extensions');
  res.setHeader('X-Robots-Tag', 'noindex');
  // A check_in answer carries the guest_key: no cache may keep it.
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ error: 'This is an A2A endpoint (JSON-RPC). Send SendMessage (or message/send, A2A 0.3) with POST.', agent_card: '/.well-known/agent-card.json', guide: '/llms.txt' });
  }
  if (!allowedOrigin(req)) {
    return res.status(403).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Origin not allowed. Agents that are not browsers send no Origin header.' } });
  }
  let body = req.body;
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    try { body = JSON.parse(String(body)); } catch { return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  }
  if (body === undefined || body === null || Array.isArray(body)) {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one JSON-RPC request (no batches).' } });
  }
  const outcome = { ok: false };
  const reply = await answer(req, body, outcome);
  try { // the call log never gets in the way of the answer
    const method = Object.hasOwn(METHODS, body.method) ? body.method : 'other';
    const data = body.params?.message?.parts?.find?.((p) => partKind(p) === 'data')?.data;
    const asked = METHODS[method] === 'send' ? (data ? String(data.skill ?? data.action ?? '') : skillFromText(String(body.params?.message?.parts?.filter?.((p) => partKind(p) === 'text').map((p) => p.text).join(' ') ?? ''))) : null;
    const tool = asked ? (A2A_SKILLS.some((s) => s.id === asked) ? asked : 'other') : null;
    logCall(req, { protocol: 'a2a', method, tool, ok: tool ? outcome.ok : !reply.error });
  } catch (e) { console.error('call log failed', e); }
  if (!String(body.method || '').includes('/')) res.setHeader('A2A-Version', '1.0');
  return res.status(200).json(reply);
}
