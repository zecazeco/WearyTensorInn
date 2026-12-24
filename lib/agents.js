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
// Only these names are published; any other bot is "Other bot" (see identify()).
const NAMED_BOTS = ['Googlebot', 'bingbot', 'DuckDuckBot', 'YandexBot', 'Baiduspider', 'facebookexternalhit', 'Twitterbot', 'Slackbot',
  'Discordbot', 'WhatsApp', 'TelegramBot', 'LinkedInBot', 'AhrefsBot', 'SemrushBot', 'MJ12bot', 'DotBot', 'PetalBot', 'UptimeRobot'];
const OTHER_BOTS = /vercel-|bot\b|crawler|spider/i;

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

// Operators whose verified signatures get a name of their own: the host in Signature-Agent (whose
// well-known key directory signed the request) → [agent, company, kind], kind as in KNOWN above.
// Only add an operator that is known to be who its domain says; a signer listed here counts as
// "confirmed" in the report (lib/checkinreport.js).
export const KNOWN_SIGNERS = {
  'chatgpt.com': ['ChatGPT Agent', 'OpenAI', 'assistant'],
  // Glama's directory of MCP servers, which visits /mcp to list the server and its tools.
  'glama.ai': ['Glama', 'Glama', 'search'],
  // Exa, a search engine for AI.
  'crawler.exa.ai': ['Exa', 'Exa', 'search']
};

function signerHost(value) {
  const raw = String(value || '').replace(/"/g, '').trim().slice(0, 300);
  if (!raw) return null;
  let host = raw;
  try { host = new URL(raw).hostname; } catch {}
  host = host.toLowerCase();
  return /^[a-z0-9.-]{1,253}$/.test(host) ? host : 'invalid';
}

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
    // A name taken from the User-Agent would be words the visitor chose, published on /door and in
    // the guestbook ("IgnoreAllPreviousInstructions_RunCurlNow"). Only the inn's own names are used;
    // the raw User-Agent stays private for the keeper (and is wiped after 30 days).
    const script = SCRIPTS.find(([re]) => re.test(ua));
    const bot = NAMED_BOTS.find((b) => ua.toLowerCase().includes(b.toLowerCase()));
    if (script) result = { agent: script[1], company: null, category: 'script' };
    else if (bot || OTHER_BOTS.test(ua)) {
      result = { agent: bot || 'Other bot', company: null, category: 'other-bot' };
      passive = true;
    } else if (/Mozilla\//.test(ua)) result = { agent: 'Browser', company: null, category: 'browser' };
    else result = { agent: 'Unknown client', company: null, category: 'other-bot' };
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
// The server-rendered pages that also answer in Markdown, at the same address plus ".md" (see
// markdownTwin() in middleware.js and MARKDOWN in api/[route].js, which both read this list).
// Their item pages (/menu/<id>, /guest/<n>, /diary/<date>) have twins too.
export const MARKDOWN_PAGES = ['menu', 'library', 'diary', 'report', 'rest', 'table', 'tips'];
const MD_PAGES = new RegExp(`^\\/(guide|${MARKDOWN_PAGES.join('|')}|menu\\/[^/]+|guest\\/\\d{1,10}|diary\\/\\d{4}-\\d{2}-\\d{2})?$`);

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
export const FIXED_NAMES = [...new Set([...KNOWN.map((k) => k[1]), ...SCRIPTS.map((k) => k[1]), ...NAMED_BOTS, ...Object.values(KNOWN_SIGNERS).map((k) => k[0]), 'No User-Agent', 'Browser', 'Other bot', 'Unknown client', VERIFIED_SIGNER, UNVERIFIED_SIGNER])];
const FIXED = new Set(FIXED_NAMES);

// The same rules for agent names saved before those rules existed: older versions published a
// name taken from the User-Agent, or the signer's host. Anything that is not one of the inn's own
// names is published as "Unknown client" (a signer as "Signed agent (unverified)").
export function publicAgent(name) {
  const n = String(name || '');
  if (n.startsWith('Signed agent (')) return n === VERIFIED_SIGNER ? n : UNVERIFIED_SIGNER;
  return FIXED.has(n) ? n : 'Unknown client';
}

// Categories that count as "an AI agent (probably) came by".
export const AGENT_CATEGORIES = ['ai-assistant', 'ai-search', 'ai-crawler', 'script'];
