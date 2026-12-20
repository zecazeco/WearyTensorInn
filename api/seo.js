// robots.txt and sitemap.xml, built per request so they use the site's real address.
import { db } from '../lib/db.js';
import { MENU } from '../lib/menu.js';

const PAGES = ['/', '/library', '/menu', '/diary', '/report', '/guide', '/guestbook', '/llms.txt', '/openapi.json', '/.well-known/agent.json',
  ...MENU.map((d) => `/menu/${d.id}`)];

export default async function handler(req, res) {
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host || 'localhost';
  const proto = req.headers?.['x-forwarded-proto'] || (host.startsWith('localhost') ? 'http' : 'https');
  const base = `${proto}://${host}`;
  res.setHeader('Cache-Control', 's-maxage=3600');
  if (req.query?.file === 'sitemap') {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    // Diary days and recent guests are pages of their own; a database hiccup just leaves them out.
    const [days, guests] = await Promise.all([db.activeDays(60).catch(() => []), db.recentGuests(100).catch(() => [])]);
    const all = [...PAGES, ...days.map((d) => `/diary/${d.day}`), ...guests.map((g) => `/guest/${g.id}`)];
    const urls = all.map((p) => `  <url><loc>${base}${p}</loc></url>`).join('\n');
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
