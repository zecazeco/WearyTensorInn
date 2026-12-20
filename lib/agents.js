// Works out who is at the door from the request headers.
//
// What can be detected:
// - AI companies' crawlers and fetchers, which announce themselves in the User-Agent.
// - Agents that sign their requests (Web Bot Auth: Signature-Agent / Signature headers).
// - Scripts and HTTP libraries (curl, python-requests, ...), which many agents use.
// What cannot: an agent driving a normal browser (computer use, browser agents)
// looks exactly like a person, unless it signs its requests.

// [pattern, agent name, company, kind]
// kind: 'assistant' = fetched live because a user asked something;
//       'crawler'   = collecting training data;
//       'search'    = indexing for an AI search engine.
const KNOWN = [
  [/Claude-User/i, 'Claude (user fetch)', 'Anthropic', 'assistant'],
  [/Claude-SearchBot/i, 'Claude SearchBot', 'Anthropic', 'search'],
  [/ClaudeBot|anthropic-ai|Claude-Web/i, 'ClaudeBot', 'Anthropic', 'crawler'],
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

// Files that mostly agents read, which tells us something even when the User-Agent is ordinary.
const AGENT_PATHS = ['/llms.txt', '/openapi.json', '/.well-known/agent.json', '/robots.txt'];

export function identify(headers, path = '/') {
  const get = (h) => (typeof headers.get === 'function' ? headers.get(h) : headers[h]) || '';
  const ua = get('user-agent');
  const signatureAgent = get('signature-agent').replace(/"/g, '');
  const signed = Boolean(signatureAgent || get('signature-input'));

  let result;
  const known = KNOWN.find(([re]) => re.test(ua));
  if (known) {
    result = { agent: known[1], company: known[2], category: `ai-${known[3]}` };
  } else if (signatureAgent) {
    let host = signatureAgent;
    try { host = new URL(signatureAgent).host; } catch {}
    result = { agent: `Signed agent (${host})`, company: host, category: 'ai-assistant' };
  } else if (!ua) {
    result = { agent: 'No User-Agent', company: null, category: 'script' };
  } else {
    const script = SCRIPTS.find(([re]) => re.test(ua));
    if (script) result = { agent: script[1], company: null, category: 'script' };
    else if (OTHER_BOTS.test(ua)) result = { agent: (ua.match(/[A-Za-z-]*bot[A-Za-z-]*/i) || ['Other bot'])[0], company: null, category: 'other-bot' };
    else if (/Mozilla\//.test(ua)) result = { agent: 'Browser', company: null, category: 'browser' };
    else result = { agent: ua.split(/[\s/;(]/)[0].slice(0, 40) || 'Unknown client', company: null, category: 'other-bot' };
  }

  return { ...result, signed, reads_agent_files: AGENT_PATHS.includes(path) };
}

// Categories that count as "an AI agent (probably) came by".
export const AGENT_CATEGORIES = ['ai-assistant', 'ai-search', 'ai-crawler', 'script'];
