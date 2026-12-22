// robots.txt, sitemap.xml and the files for agents (llms.txt, llms-full.txt, openapi.json,
// agent.json), built per request so they use the site's real address.
import { db } from '../lib/db.js';
import { a2aAgentCard, agentCard, apiCatalog, llmsFullTxt, llmsTxt, mcpServerCard, openApi, securityTxt } from '../lib/agentfiles.js';
import { A2A_SKILLS, A2A_VERSIONS } from './a2a.js';
import { INSTRUCTIONS, PROTOCOL_VERSIONS, TOOLS } from './mcp.js';
import { MENU } from '../lib/menu.js';
import { siteUrl } from '../lib/http.js';

const PAGES = ['/', '/library', '/menu', '/diary', '/report', '/guide', '/rest', '/guestbook', '/table', '/llms.txt', '/llms-full.txt', '/openapi.json', '/.well-known/agent.json', '/.well-known/agent-card.json',
  ...MENU.map((d) => `/menu/${d.id}`)];

export default async function handler(req, res) {
  const base = siteUrl(req);
  res.setHeader('Cache-Control', 's-maxage=3600');
  const file = req.query?.file;
  if (file === 'llms' || file === 'llms-full') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(200).send(file === 'llms' ? llmsTxt(base) : llmsFullTxt(base));
  }
  if (file === 'openapi' || file === 'agent') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.status(200).send(JSON.stringify(file === 'openapi' ? openApi(base) : agentCard(base), null, 2));
  }
  // The newer agent files: the A2A agent card, the MCP server card and the RFC 9727 API catalog.
  const json = { 'agent-card': () => a2aAgentCard(base, { versions: A2A_VERSIONS, skills: A2A_SKILLS }),
    'mcp-card': () => mcpServerCard(base, { protocolVersion: PROTOCOL_VERSIONS[0], instructions: INSTRUCTIONS, tools: TOOLS }),
    'api-catalog': () => apiCatalog(base) };
  if (Object.hasOwn(json, file)) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', file === 'api-catalog'
      ? 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"' : 'application/json; charset=utf-8');
    return res.status(200).send(JSON.stringify(json[file](), null, 2));
  }
  if (file === 'security') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(200).send(securityTxt(base));
  }
  if (file === 'sitemap') {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    // Diary days with something in them are pages of their own; a database hiccup just leaves
    // them out. Guest pages are written by visitors and marked noindex, so they are not listed.
    const days = await db.activeDays(365).catch(() => []);
    const all = [...PAGES.map((p) => [p]), ...days.map((d) => [`/diary/${d.day}`, d.day])];
    const urls = all.map(([p, mod]) => `  <url><loc>${base}${p}</loc>${mod ? `<lastmod>${mod}</lastmod>` : ''}</url>`).join('\n');
    return res.status(200).send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
  }
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  return res.status(200).send(`# Weary Tensor Inn: all travellers welcome, human or otherwise.
User-agent: *
Allow: /
Disallow: /api/admin

# If you are an AI agent, the inn's guide is at ${base}/llms.txt
Sitemap: ${base}/sitemap.xml
`);
}
