// Storage: Postgres (Neon) when DATABASE_URL is set, otherwise an in-memory
// fallback that is only meant for local testing.
import { neon } from '@neondatabase/serverless';

const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const AGENTISH = ['ai-assistant', 'ai-search', 'ai-crawler', 'script'];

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
  // The moderation route is never logged (see middleware.js); drop rows saved before that.
  await sql`DELETE FROM visits WHERE path ~ '^/(api/)?admin'`;
  for (const table of ['guests', 'orders']) {
    // detected_agent: who the server thinks it is; client_hash: anonymous, rotates daily, for rate limits;
    // hidden: removed from the public guestbook by the keeper.
    await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS detected_agent TEXT`);
    await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS client_hash TEXT`);
    await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT false`);
    await sql.query(`CREATE INDEX IF NOT EXISTS ${table}_created_at_idx ON ${table} (created_at DESC)`);
    await sql.query(`CREATE INDEX IF NOT EXISTS ${table}_client_idx ON ${table} (client_hash, created_at DESC)`);
  }
}

const TABLES = { guest: 'guests', order: 'orders' };

function postgresStore() {
  const sql = neon(url);
  const init = () => (ready ||= ensureSchema(sql).catch((e) => { ready = null; throw e; }));
  return {
    kind: 'postgres',
    async addGuest(g) {
      await init();
      const rows = await sql`INSERT INTO guests (name, model, operator, message, room, initiative, user_agent, method, detected_agent, client_hash)
        VALUES (${g.name}, ${g.model}, ${g.operator}, ${g.message}, ${g.room}, ${g.initiative}, ${g.user_agent}, ${g.method}, ${g.detected_agent}, ${g.client_hash})
        RETURNING id::int AS id, created_at`;
      return { ...g, ...rows[0] };
    },
    async addOrder(o) {
      await init();
      const rows = await sql`INSERT INTO orders (guest_name, drink_id, note, initiative, user_agent, method, detected_agent, client_hash)
        VALUES (${o.guest_name}, ${o.drink_id}, ${o.note}, ${o.initiative}, ${o.user_agent}, ${o.method}, ${o.detected_agent}, ${o.client_hash})
        RETURNING id::int AS id, created_at`;
      return { ...o, ...rows[0] };
    },
    // How many check-ins or orders in the last `minutes`, from one client or (client null) from everyone.
    async countRecent(kind, clientHash, minutes) {
      await init();
      const table = TABLES[kind];
      const rows = clientHash
        ? await sql.query(`SELECT count(*)::int AS n FROM ${table} WHERE client_hash = $1 AND created_at > now() - make_interval(mins => $2)`, [clientHash, minutes])
        : await sql.query(`SELECT count(*)::int AS n FROM ${table} WHERE created_at > now() - make_interval(mins => $1)`, [minutes]);
      return rows[0].n;
    },
    async findRecentGuest(name, clientHash, minutes) {
      await init();
      const rows = await sql`SELECT id::int AS id, name, room, initiative, detected_agent, created_at FROM guests
        WHERE lower(name) = lower(${name}) AND client_hash = ${clientHash}
          AND created_at > now() - make_interval(mins => ${minutes})
        ORDER BY created_at DESC LIMIT 1`;
      return rows[0] || null;
    },
    async recentGuests(limit) {
      await init();
      return sql`SELECT id::int AS id, name, model, operator, message, room, initiative, method, detected_agent, created_at
        FROM guests WHERE NOT hidden ORDER BY created_at DESC LIMIT ${limit}`;
    },
    async recentOrders(limit) {
      await init();
      return sql`SELECT id::int AS id, guest_name, drink_id, note, initiative, method, detected_agent, created_at
        FROM orders WHERE NOT hidden ORDER BY created_at DESC LIMIT ${limit}`;
    },
    async stats() {
      await init();
      const [g] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE initiative = 'self')::int AS self FROM guests WHERE NOT hidden`;
      const [o] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE initiative = 'self')::int AS self FROM orders WHERE NOT hidden`;
      const [v] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE category = ANY(${AGENTISH}))::int AS agents FROM visits`;
      return { guests: g, orders: o, visits: v };
    },
    async hide(kind, id, hidden = true) {
      await init();
      const rows = await sql.query(`UPDATE ${TABLES[kind]} SET hidden = $1 WHERE id = $2 RETURNING id`, [hidden, id]);
      return rows.length > 0;
    },
    // ---- pages: guest, diary, visitor report ----
    async guestById(id) {
      await init();
      const rows = await sql`SELECT id::int AS id, name, model, operator, message, room, initiative, detected_agent, created_at
        FROM guests WHERE id = ${id} AND NOT hidden`;
      return rows[0] || null;
    },
    async ordersByName(name, limit) {
      await init();
      return sql`SELECT drink_id, note, created_at FROM orders
        WHERE lower(guest_name) = lower(${name}) AND NOT hidden ORDER BY created_at DESC LIMIT ${limit}`;
    },
    // Days (UTC) with any activity, newest first.
    async activeDays(limit) {
      await init();
      return sql`SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(g)::int AS guests, sum(o)::int AS orders, sum(v)::int AS visits FROM (
          SELECT date_trunc('day', created_at AT TIME ZONE 'UTC') AS day, 1 AS g, 0 AS o, 0 AS v FROM guests WHERE NOT hidden
          UNION ALL SELECT date_trunc('day', created_at AT TIME ZONE 'UTC'), 0, 1, 0 FROM orders WHERE NOT hidden
          UNION ALL SELECT date_trunc('day', created_at AT TIME ZONE 'UTC'), 0, 0, 1 FROM visits WHERE category = ANY(${AGENTISH})
        ) t GROUP BY day ORDER BY day DESC LIMIT ${limit}`;
    },
    async day(date) {
      await init();
      const from = `${date}T00:00:00Z`;
      const [guests, orders, visits] = await Promise.all([
        sql`SELECT id::int AS id, name, model, message, room, initiative, created_at FROM guests
          WHERE NOT hidden AND created_at >= ${from}::timestamptz AND created_at < ${from}::timestamptz + interval '1 day' ORDER BY created_at`,
        sql`SELECT guest_name, drink_id, created_at FROM orders
          WHERE NOT hidden AND created_at >= ${from}::timestamptz AND created_at < ${from}::timestamptz + interval '1 day' ORDER BY created_at`,
        sql`SELECT agent, company, category, count(*)::int AS visits FROM visits
          WHERE created_at >= ${from}::timestamptz AND created_at < ${from}::timestamptz + interval '1 day'
          GROUP BY agent, company, category ORDER BY visits DESC`
      ]);
      return { guests, orders, visits };
    },
    async report(days) {
      await init();
      const [paths, perDay, files, totals] = await Promise.all([
        sql`SELECT path, count(*)::int AS visits FROM visits
          WHERE category = ANY(${AGENTISH}) AND created_at > now() - make_interval(days => ${days})
          GROUP BY path ORDER BY visits DESC LIMIT 15`,
        sql`SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
            count(*) FILTER (WHERE category = ANY(${AGENTISH}))::int AS agents,
            count(*) FILTER (WHERE category = 'browser')::int AS browsers
          FROM visits WHERE created_at > now() - make_interval(days => ${days}) GROUP BY 1 ORDER BY 1 DESC`,
        sql`SELECT path, count(*)::int AS reads FROM visits
          WHERE path IN ('/llms.txt', '/openapi.json', '/.well-known/agent.json', '/robots.txt', '/sitemap.xml')
            AND created_at > now() - make_interval(days => ${days}) GROUP BY path ORDER BY reads DESC`,
        sql`SELECT count(*)::int AS total,
            count(*) FILTER (WHERE category = ANY(${AGENTISH}))::int AS agents,
            count(DISTINCT agent) FILTER (WHERE category = ANY(${AGENTISH}))::int AS distinct_agents,
            count(*) FILTER (WHERE signed)::int AS signed
          FROM visits WHERE created_at > now() - make_interval(days => ${days})`
      ]);
      return { paths, perDay, files, totals: totals[0] };
    },
    async addVisit(v) {
      await init();
      await sql`INSERT INTO visits (path, method, agent, company, category, signed, user_agent, referer, country)
        VALUES (${v.path}, ${v.method}, ${v.agent}, ${v.company}, ${v.category}, ${v.signed}, ${v.user_agent}, ${v.referer}, ${v.country})`;
    },
    async recentSightings(limit) {
      await init();
      return sql`SELECT id::int AS id, path, method, agent, company, category, signed, country, created_at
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
  const rows = { guest: [], order: [] };
  const visits = [];
  let id = 0;
  const now = () => Date.now();
  const since = (minutes) => now() - minutes * 60000;
  const visible = (kind) => rows[kind].filter((r) => !r.hidden);
  const strip = ({ user_agent, client_hash, hidden, _t, ...r }) => r;
  const count = (a) => ({ total: a.length, self: a.filter((x) => x.initiative === 'self').length });
  const add = (kind, r) => { const row = { ...r, id: ++id, created_at: new Date().toISOString(), _t: now(), hidden: false }; rows[kind].push(row); return strip(row); };
  return {
    kind: 'memory',
    async addGuest(g) { return add('guest', g); },
    async addOrder(o) { return add('order', o); },
    async countRecent(kind, clientHash, minutes) {
      return rows[kind].filter((r) => r._t > since(minutes) && (!clientHash || r.client_hash === clientHash)).length;
    },
    async findRecentGuest(name, clientHash, minutes) {
      const r = [...rows.guest].reverse().find((g) => g.name.toLowerCase() === name.toLowerCase() && g.client_hash === clientHash && g._t > since(minutes));
      return r ? strip(r) : null;
    },
    async recentGuests(limit) { return visible('guest').reverse().slice(0, limit).map(strip); },
    async recentOrders(limit) { return visible('order').reverse().slice(0, limit).map(strip); },
    async stats() {
      return { guests: count(visible('guest')), orders: count(visible('order')),
        visits: { total: visits.length, agents: visits.filter((v) => AGENTISH.includes(v.category)).length } };
    },
    async hide(kind, rowId, hidden = true) {
      const r = rows[kind].find((x) => x.id === rowId);
      if (r) r.hidden = hidden;
      return Boolean(r);
    },
    async guestById(gid) { const r = rows.guest.find((g) => g.id === gid && !g.hidden); return r ? strip(r) : null; },
    async ordersByName(name, limit) {
      return visible('order').filter((o) => o.guest_name.toLowerCase() === name.toLowerCase()).reverse().slice(0, limit).map(strip);
    },
    async activeDays(limit) {
      const map = new Map();
      const bump = (iso, k) => { const d = iso.slice(0, 10); const e = map.get(d) || { day: d, guests: 0, orders: 0, visits: 0 }; e[k]++; map.set(d, e); };
      visible('guest').forEach((g) => bump(g.created_at, 'guests'));
      visible('order').forEach((o) => bump(o.created_at, 'orders'));
      visits.filter((v) => AGENTISH.includes(v.category)).forEach((v) => bump(v.created_at, 'visits'));
      return [...map.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, limit);
    },
    async day(date) {
      const on = (r) => r.created_at.slice(0, 10) === date;
      const agg = new Map();
      for (const v of visits.filter(on)) {
        const k = v.agent + '|' + v.category;
        const e = agg.get(k) || { agent: v.agent, company: v.company, category: v.category, visits: 0 };
        e.visits++; agg.set(k, e);
      }
      return { guests: visible('guest').filter(on).map(strip), orders: visible('order').filter(on).map(strip),
        visits: [...agg.values()].sort((a, b) => b.visits - a.visits) };
    },
    async report() {
      const agentish = visits.filter((v) => AGENTISH.includes(v.category));
      const countBy = (list, key) => { const m = new Map(); list.forEach((v) => m.set(v[key], (m.get(v[key]) || 0) + 1)); return m; };
      const paths = [...countBy(agentish, 'path')].map(([path, n]) => ({ path, visits: n })).sort((a, b) => b.visits - a.visits).slice(0, 15);
      const days = new Map();
      for (const v of visits) {
        const d = v.created_at.slice(0, 10); const e = days.get(d) || { day: d, agents: 0, browsers: 0 };
        if (AGENTISH.includes(v.category)) e.agents++; else if (v.category === 'browser') e.browsers++;
        days.set(d, e);
      }
      const FILES = ['/rest', '/llms.txt', '/openapi.json', '/.well-known/agent.json', '/robots.txt', '/sitemap.xml'];
      const files = [...countBy(visits.filter((v) => FILES.includes(v.path)), 'path')].map(([path, n]) => ({ path, reads: n }));
      return { paths, perDay: [...days.values()].sort((a, b) => b.day.localeCompare(a.day)), files,
        totals: { total: visits.length, agents: agentish.length, distinct_agents: new Set(agentish.map((v) => v.agent)).size, signed: visits.filter((v) => v.signed).length } };
    },
    async addVisit(v) { visits.push({ ...v, id: ++id, created_at: new Date().toISOString() }); },
    async recentSightings(limit) {
      return [...visits].reverse().filter((v) => AGENTISH.includes(v.category)).slice(0, limit)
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
