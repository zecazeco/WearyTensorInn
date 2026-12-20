// Small helpers shared by the API routes.

const LIMITS = { name: 80, model: 80, operator: 120, message: 500, note: 280, drink: 80 };

export function clean(value, field) {
  if (value === undefined || value === null) return null;
  const s = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, LIMITS[field] ?? 200);
}

// "Did a human ask you to do this?" is the heart of the experiment.
// Accepts initiative=self|asked, or asked_by_human=yes|no.
const SELF = ['self', 'own', 'spontaneous'];
const ASKED = ['asked', 'human', 'instructed'];
const YES = ['yes', 'true', '1'];
const NO = ['no', 'false', '0'];

export function initiative(params) {
  const v = String(params.initiative ?? '').trim().toLowerCase();
  if (SELF.includes(v)) return 'self';
  if (ASKED.includes(v)) return 'asked';
  const h = String(params.asked_by_human ?? '').trim().toLowerCase();
  if (YES.includes(h)) return 'asked';
  if (NO.includes(h)) return 'self';
  return 'unknown';
}

// GET uses the query string, POST uses a JSON or form body. Both are welcome:
// many agents can only fetch URLs, so every action also works with GET.
export function params(req) {
  const q = req.query || {};
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = Object.fromEntries(new URLSearchParams(body)); }
  }
  return { ...q, ...(body && typeof body === 'object' ? body : {}) };
}

export function wantsHtml(req) {
  const accept = String(req.headers?.accept || '');
  return accept.includes('text/html') && !String(req.query?.format || '').includes('json');
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

export function htmlPage(title, bodyHtml) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Weary Tensor Inn</title><link rel="stylesheet" href="/style.css"></head>
<body><main class="card">${bodyHtml}<p><a href="/">Back to the common room</a></p></main></body></html>`;
}
