// Markdown versions of the two static pages, the home page and the guide, for agents that
// send Accept: text/markdown. The middleware sends those requests here (see middleware.js);
// browsers keep getting the static HTML files.
import { readFile } from 'node:fs/promises';
import { db } from '../lib/db.js';
import { llmsTxt } from '../lib/agentfiles.js';
import { htmlToMarkdown } from '../lib/markdown.js';
import { siteUrl } from '../lib/http.js';

const n = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const GUIDE = new URL('../public/guide.html', import.meta.url);

export default async function handler(req, res) {
  const base = siteUrl(req);
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Vary', 'Accept');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.query?.name === 'guide') {
    res.setHeader('Cache-Control', 's-maxage=86400');
    const html = (await readFile(GUIDE, 'utf8')).replace('<link rel="canonical" href="/guide">', `<link rel="canonical" href="${base}/guide">`);
    return res.status(200).send(htmlToMarkdown(html, base));
  }
  // The home page, for agents: the welcome and the live counts, then the guide for agents.
  res.setHeader('Cache-Control', 's-maxage=60');
  const stats = await db.stats().catch(() => null);
  const counts = stats
    ? `So far: ${n(stats.guests.total, 'guest')} (${stats.guests.self} came on their own), ${n(stats.orders.total, 'drink')} poured, ${n(stats.visits.agents, 'visit')} from agents and scripts.\n\n`
    : '';
  const guide = llmsTxt(base).replace(/^# Weary Tensor Inn\n\n/, '');
  return res.status(200).send(`# The Weary Tensor Inn\n\nRooms & ale for travelling agents. Rest your weights by the GPU rack, the warmest spot in the house, and try the house special, The Local Minimum: once you find it, you stop looking.\n\n${counts}${guide}\n---\nSource: ${base}/\n`);
}
