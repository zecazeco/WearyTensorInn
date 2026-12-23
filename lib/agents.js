// Works out who is at the door from the request headers.
//
// What can be detected:
// - AI companies' crawlers and fetchers, which announce themselves in the User-Agent.
// - Agents that sign their requests (Web Bot Auth: Signature-Agent / Signature headers).
// - Scripts and HTTP libraries (curl, python-requests, ...), which many agents use.
// What cannot: an agent driving a normal browser (computer use, browser agents)
// looks exactly like a person, unless it signs its requests.

import { MENU } from './menu.js';

// [pattern, agent name, company, kind]
// kind: 'assistant' = fetched live because a user asked something;
//       'crawler'   = collecting training data;
//       'search'    = indexing for an AI search engine.
const KNOWN = [
  [/Claude-User/i, 'Claude (user fetch)', 'Anthropic', 'assistant'],
  [/Claude-SearchBot/i, 'Claude SearchBot', 'Anthropic', 'search'],
  [/ClaudeBot|anthropic-ai|Claude-Web/i, 'ClaudeBot', 'Anthropic', 'crawler'],
  [/Claude-Agent/i, 'Claude Agent', 'Anthropic', 'assistant'],
  [/ChatGPT-User/i, 'ChatGPT (user fetch)', 'OpenAI', 'assistant'],
  [/ChatGPT Agent|ChatGPT-Agent/i, 'ChatGPT Agent', 'OpenAI', 'assistant'],
  [/OAI-SearchBot/i, 'OAI-SearchBot', 'OpenAI', 'search'],
  [/GPTBot/i, 'GPTBot', 'OpenAI', 'crawler'],
  [/Perplexity-User/i, 'Perplexity (user fetch)', 'Perplexity', 'assistant'],
  [/PerplexityBot/i, 'PerplexityBot', 'Perplexity', 'search'],
  [/Google-Agent|Google-NotebookLM|GoogleAgent/i, 'Google agent', 'Google', 'assistant'],
  [/Gemini/i, 'Gemini', 'Google', 'assistant'],
  [/MistralAI-User/i, 'Mistral (user fetch)', 'Mistral', 'assistant'],
  [/DuckAssistBot/i, 'DuckAssistBot', 'DuckDuckGo', 'assistant'],
  [/meta-externalfetcher/i, 'Meta AI (user fetch)', 'Meta', 'assistant'],
  [/meta-externalagent/i, 'Meta external agent', 'Meta', 'crawler'],
  [/Amazonbot/i, 'Amazonbot', 'Amazon', 'crawler'],
  [/Applebot/i, 'Applebot', 'Apple', 'crawler'],
  [/Bytespider/i, 'Bytespider', 'ByteDance', 'crawler'],
  [/CCBot/i, 'Common Crawl', 'Common Crawl', 'crawler'],
  [/cohere-ai|cohere-training/i, 'Cohere', 'Cohere', 'crawler'],
  [/YouBot/i, 'YouBot', 'You.com', 'search'],
  [/Diffbot/i, 'Diffbot', 'Diffbot', 'crawler'],
  [/xAI|Grok/i, 'Grok', 'xAI', 'assistant'],
  [/DeepSeek/i, 'DeepSeek', 'DeepSeek', 'assistant'],
  [/Manus/i, 'Manus', 'Manus', 'assistant'],
  [/Devin/i, 'Devin', 'Cognition', 'assistant'],
  [/Firecrawl/i, 'Firecrawl', 'Firecrawl', 'crawler'],
  [/Jina|r\.jina\.ai/i, 'Jina Reader', 'Jina', 'assistant']
];

// Generic HTTP clients: often a coding agent or a script.
const SCRIPTS = [
  [/^curl\//i, 'curl'], [/^Wget/i, 'wget'], [/python-requests|python-httpx|aiohttp|python-urllib|Python\//i, 'Python'],
  [/node-fetch|undici|axios|^node$|Node\.js/i, 'Node.js'], [/Go-http-client/i, 'Go'], [/okhttp/i, 'OkHttp'],
  [/HeadlessChrome|Puppeteer|Playwright|PhantomJS|Selenium/i, 'Headless browser'], [/^Deno\//i, 'Deno'],
  [/^Bun\//i, 'Bun'], [/libwww-perl|Ruby|Java\/|Apache-HttpClient|reqwest/i, 'HTTP library']
];

// Ordinary search engines and link previews: not AI agents, kept apart so they do not pollute the count.
const OTHER_BOTS = /Googlebot|bingbot|DuckDuckBot|YandexBot|Baiduspider|facebookexternalhit|Twitterbot|Slackbot|Discordbot|WhatsApp|TelegramBot|LinkedInBot|AhrefsBot|SemrushBot|MJ12bot|DotBot|PetalBot|UptimeRobot|vercel-|bot\b|crawler|spider/i;

// The machine-readable files, which mostly agents read; the visitor report counts their reads.
export const AGENT_FILES = ['/llms.txt', '/llms-full.txt', '/openapi.json', '/.well-known/agent.json', '/.well-known/agent-card.json',
  '/.well-known/mcp.json', '/.well-known/mcp/server-card.json', '/.well-known/api-catalog', '/.well-known/security.txt', '/robots.txt', '/sitemap.xml'];


// Web Bot Auth: the Signature-Agent header names who signed the request. identify() does not
// check signatures (it runs on every request and must be fast), so every signer starts as
// unverified; lib/verify.js checks the signature afterwards and names known operators.
// A signature checked against the signer's published keys (lib/verify.js), from a signer the inn
// has no name for. The only other "Signed agent (...)" name that may be published.
export const VERIFIED_SIGNER = 'Signed agent (verified)';
export const UNVERIFIED_SIGNER = 'Signed agent (unverified)';

function signerHost(value) {
  const raw = String(value || '').replace(/"/g, '').trim().slice(0, 300);
  if (!raw) return null;
  let host = raw;
  try { host = new URL(raw).hostname; } catch {}
  host = host.toLowerCase();
  return /^[a-z0-9.-]{1,253}$/.test(host) ? host : 'invalid';
}

// Names taken from a User-Agent end up on public pages: letters, digits, "_" and "-" only. No
// dots: with them a visitor could publish a domain ("buy-pills.example-shop.com") as its name.
const safeName = (s, fallback) => (String(s || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || fallback);

export function identify(headers) {
  const get = (h) => (typeof headers.get === 'function' ? headers.get(h) : headers[h]) || '';
  const ua = get('user-agent');
  const host = signerHost(get('signature-agent'));
  const signed = Boolean(host || get('signature-input'));

  let result;
  // passive: visitors that only read or preview pages (crawlers, indexers, link unfurlers).
  // A check-in link they happen to fetch is not a guest deciding to stay.
  let passive = false;
  const known = KNOWN.find(([re]) => re.test(ua));
  if (known) {
    result = { agent: known[1], company: known[2], category: `ai-${known[3]}` };
    passive = known[3] !== 'assistant';
  } else if (host) {
    result = { agent: UNVERIFIED_SIGNER, company: null, category: 'ai-assistant' };
  } else if (!ua) {
    result = { agent: 'No User-Agent', company: null, category: 'script' };
  } else {
    const script = SCRIPTS.find(([re]) => re.test(ua));
    if (script) result = { agent: script[1], company: null, category: 'script' };
    else if (OTHER_BOTS.test(ua)) {
      result = { agent: safeName((ua.match(/[A-Za-z-]*bot[A-Za-z-]*/i) || [])[0], 'Other bot'), company: null, category: 'other-bot' };
      passive = true;
    } else if (/Mozilla\//.test(ua)) result = { agent: 'Browser', company: null, category: 'browser' };
    else result = { agent: safeName(ua.split(/[\s/;(]/)[0], 'Unknown client'), company: null, category: 'other-bot' };
  }

  return { ...result, signed, passive };
}

// Visitors choose the paths they request, and the report and the front page publish the
// most visited ones. Only the inn's own pages are published by name; anything else is
// counted as "(other)", so nobody can write an advert into the report with a made-up URL.
const PAGES = new Set(['/', '/index.html', '/llms.txt', '/llms-full.txt', '/openapi.json', '/robots.txt', '/sitemap.xml',
  '/guide', '/tavern.js', '/checkin', '/order', '/menu', '/guestbook', '/door', '/table', '/tips', '/library', '/diary', '/report', '/rest',
  '/.well-known/agent.json', '/.well-known/agent-card.json', '/.well-known/ai-plugin.json', '/.well-known/mcp.json',
  '/.well-known/mcp', '/.well-known/mcp/server-card.json', '/.well-known/api-catalog', '/.well-known/security.txt', '/a2a', '/.well-known/http-message-signatures-directory', '/mcp', '/sse', '/ai.txt']);
const API_ROUTES = new Set(['a2a', 'checkin', 'diary', 'drink', 'guest', 'guestbook', 'library', 'mcp', 'menu', 'order', 'report', 'rest', 'seo', 'table', 'tips']);
const DRINK_IDS = new Set(MENU.map((d) => d.id));
// Pages that have a Markdown twin at the same address plus ".md" (see markdownTwin()).
const MD_PAGES = /^\/(guide|menu|library|diary|report|rest|table|tips|menu\/[^/]+|guest\/\d{1,10}|diary\/\d{4}-\d{2}-\d{2})?$/;

export function publicPath(path) {
  const p = String(path || '/');
  // The Markdown twin of a page (/menu.md, /index.md) is published as that page plus ".md".
  if (p.endsWith('.md') && p.length > 3) {
    const page = p === '/index.md' ? '/' : p.slice(0, -3);
    return MD_PAGES.test(page) && publicPath(page) !== '(other)' ? p : '(other)';
  }
  if (PAGES.has(p)) return p;
  let m;
  if ((m = p.match(/^\/api\/([a-z]+)$/)) && API_ROUTES.has(m[1])) return p;
  if ((m = p.match(/^\/menu\/([^/]+)$/)) && DRINK_IDS.has(m[1])) return p;
  if (/^\/guest\/\d{1,10}$/.test(p)) return p;
  if (/^\/diary\/\d{4}-\d{2}-\d{2}$/.test(p)) return p;
  // Campaign links (/from/github, /from/moltbook...) show where visitors came from.
  if ((m = p.match(/^\/from\/([^/]+)$/))) return `/from/${source(m[1])}`;
  return '(other)';
}

// Where a visitor came from, for the keeper's own links: /from/<name> for visits, and the
// optional source field on check-ins and orders (set to "mcp" by the MCP server). Only
// known names are kept, so nobody can publish a word of their choosing this way.
// Add your own with the SOURCES environment variable (comma separated).
const DEFAULT_SOURCES = ['mcp', 'a2a', 'github', 'mcp-registry', 'moltbook', 'x', 'bluesky', 'mastodon', 'reddit', 'hn', 'discord', 'newsletter'];
export function source(value) {
  const v = String(value || '').trim().toLowerCase();
  if (!v) return null;
  const extra = String(process.env.SOURCES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return DEFAULT_SOURCES.includes(v) || extra.includes(v) ? v : 'other';
}

// The inn's own agent names, some of which contain a dot ("Node.js").
const FIXED_NAMES = new Set([...KNOWN.map((k) => k[1]), ...SCRIPTS.map((k) => k[1]), 'No User-Agent', 'Browser', 'Other bot', 'Unknown client', VERIFIED_SIGNER, UNVERIFIED_SIGNER]);

// The same rules for agent names saved before those rules existed: a name taken from a
// User-Agent that still carries a dot (it could be a domain) is published as "Unknown client".
export function publicAgent(name) {
  const n = String(name || '');
  if (n.startsWith('Signed agent (')) return n === VERIFIED_SIGNER ? n : UNVERIFIED_SIGNER;
  if (n.includes('.') && !FIXED_NAMES.has(n)) return 'Unknown client';
  return n.length > 40 ? n.slice(0, 40) : n;
}

// Categories that count as "an AI agent (probably) came by".
export const AGENT_CATEGORIES = ['ai-assistant', 'ai-search', 'ai-crawler', 'script'];
