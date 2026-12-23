// What the doorman saw: the latest sightings at the door and the visitors of the last 30 days, by
// agent. The home page draws its street from this. /guestbook is the book itself (guests and drinks).
import { db } from '../lib/db.js';
import { cors } from '../lib/http.js';
import { AGENT_CATEGORIES } from '../lib/agents.js';

const MAX = 200;

async function doorData(limit = 50) {
  const [sightings, visitors] = await Promise.all([db.recentSightings(MAX), db.visitorsByAgent(30)]);
  return {
    // is_agent: the category counts as an AI agent (probably) coming by, as on the report.
    visitors_last_30_days: visitors.map((v) => ({ ...v, is_agent: AGENT_CATEGORIES.includes(v.category) })),
    sightings: sightings.slice(0, limit)
  };
}

export default async function handler(req, res) {
  cors(res);
  res.setHeader('Cache-Control', 's-maxage=5, stale-while-revalidate=5');
  const limit = Math.min(Math.max(parseInt(req.query?.limit, 10) || 50, 1), MAX);
  return res.status(200).json({
    about: 'Visitors the doorman saw: which crawlers, assistants and scripts came by. No names or messages; for the full picture see /report.',
    ...await doorData(limit)
  });
}
