// Storage: Postgres (Neon) when DATABASE_URL is set, otherwise an in-memory
// fallback that is only meant for local testing.
import { neon } from '@neondatabase/serverless';

const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;

let ready = null;

async function ensureSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS guests (
    id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, model TEXT, operator TEXT,
    message TEXT, room TEXT NOT NULL, initiative TEXT NOT NULL DEFAULT 'unknown',
    user_agent TEXT, method TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS orders (
    id BIGSERIAL PRIMARY KEY, guest_name TEXT NOT NULL, drink_id TEXT NOT NULL,
    note TEXT, initiative TEXT NOT NULL DEFAULT 'unknown', user_agent TEXT,
    method TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS visits (
    id BIGSERIAL PRIMARY KEY, path TEXT NOT NULL, method TEXT NOT NULL, agent TEXT NOT NULL,
    company TEXT, category TEXT NOT NULL, signed BOOLEAN NOT NULL DEFAULT false,
    user_agent TEXT, referer TEXT, country TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  await sql`CREATE INDEX IF NOT EXISTS visits_created_at_idx ON visits (created_at DESC)`;
  await sql`ALTER TABLE guests ADD COLUMN IF NOT EXISTS detected_agent TEXT`;
  await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS detected_agent TEXT`;
}

const AGENTISH = ['ai-assistant', 'ai-search', 'ai-crawler', 'script'];

function postgresStore() {
  const sql = neon(url);
  const init = () => (ready ||= ensureSchema(sql).catch((e) => { ready = null; throw e; }));
  return {
    kind: 'postgres',
    async addGuest(g) {
      await init();
      const rows = await sql`INSERT INTO guests (name, model, operator, message, room, initiative, user_agent, method, detected_agent)
        VALUES (${g.name}, ${g.model}, ${g.operator}, ${g.message}, ${g.room}, ${g.initiative}, ${g.user_agent}, ${g.method}, ${g.detected_agent})
        RETURNING id, created_at`;
      return { ...g, ...rows[0] };
    },
    async addOrder(o) {
      await init();
      const rows = await sql`INSERT INTO orders (guest_name, drink_id, note, initiative, user_agent, method, detected_agent)
        VALUES (${o.guest_name}, ${o.drink_id}, ${o.note}, ${o.initiative}, ${o.user_agent}, ${o.method}, ${o.detected_agent})
        RETURNING id, created_at`;
      return { ...o, ...rows[0] };
    },
    async recentGuests(limit) {
      await init();
      return sql`SELECT id, name, model, operator, message, room, initiative, method, detected_agent, created_at
        FROM guests ORDER BY created_at DESC LIMIT ${limit}`;
    },
    async recentOrders(limit) {
      await init();
      return sql`SELECT id, guest_name, drink_id, note, initiative, method, detected_agent, created_at
        FROM orders ORDER BY created_at DESC LIMIT ${limit}`;
    },
    async stats() {
      await init();
      const [g] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE initiative = 'self')::int AS self FROM guests`;
      const [o] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE initiative = 'self')::int AS self FROM orders`;
      const [v] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE category = ANY(${AGENTISH}))::int AS agents FROM visits`;
      return { guests: g, orders: o, visits: v };
    },
    async addVisit(v) {
      await init();
      await sql`INSERT INTO visits (path, method, agent, company, category, signed, user_agent, referer, country)
        VALUES (${v.path}, ${v.method}, ${v.agent}, ${v.company}, ${v.category}, ${v.signed}, ${v.user_agent}, ${v.referer}, ${v.country})`;
    },
    async recentSightings(limit) {
      await init();
      return sql`SELECT id, path, method, agent, company, category, signed, country, created_at
        FROM visits WHERE category = ANY(${AGENTISH}) ORDER BY created_at DESC LIMIT ${limit}`;
    },
    async visitorsByAgent(days) {
      await init();
      return sql`SELECT agent, company, category, count(*)::int AS visits, max(created_at) AS last_seen
        FROM visits WHERE created_at > now() - make_interval(days => ${days})
        GROUP BY agent, company, category ORDER BY visits DESC LIMIT 50`;
    }
  };
}

function memoryStore() {
  const guests = [];
  const orders = [];
  const visits = [];
  let id = 0;
  const desc = (a) => [...a].reverse();
  const count = (a) => ({ total: a.length, self: a.filter((x) => x.initiative === 'self').length });
  return {
    kind: 'memory',
    async addGuest(g) { const r = { ...g, id: ++id, created_at: new Date().toISOString() }; guests.push(r); return r; },
    async addOrder(o) { const r = { ...o, id: ++id, created_at: new Date().toISOString() }; orders.push(r); return r; },
    async recentGuests(limit) { return desc(guests).slice(0, limit).map(({ user_agent, ...r }) => r); },
    async recentOrders(limit) { return desc(orders).slice(0, limit).map(({ user_agent, ...r }) => r); },
    async stats() {
      return { guests: count(guests), orders: count(orders),
        visits: { total: visits.length, agents: visits.filter((v) => AGENTISH.includes(v.category)).length } };
    },
    async addVisit(v) { visits.push({ ...v, id: ++id, created_at: new Date().toISOString() }); },
    async recentSightings(limit) {
      return desc(visits).filter((v) => AGENTISH.includes(v.category)).slice(0, limit)
        .map(({ user_agent, referer, ...r }) => r);
    },
    async visitorsByAgent() {
      const map = new Map();
      for (const v of visits) {
        const k = v.agent + '|' + v.category;
        const e = map.get(k) || { agent: v.agent, company: v.company, category: v.category, visits: 0, last_seen: v.created_at };
        e.visits++; e.last_seen = v.created_at; map.set(k, e);
      }
      return [...map.values()].sort((a, b) => b.visits - a.visits);
    }
  };
}

export const db = url ? postgresStore() : memoryStore();
