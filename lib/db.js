// Storage: Postgres (Neon) when DATABASE_URL is set, otherwise an in-memory
// fallback that is only meant for local testing.
import { neon } from '@neondatabase/serverless';
import { publicAgent, publicPath, UNVERIFIED_SIGNER, VERIFIED_SIGNER } from './agents.js';

const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const AGENTISH = ['ai-assistant', 'ai-search', 'ai-crawler', 'script'];
// The machine-readable files counted in the visitor report.
const AGENT_FILES = ['/llms.txt', '/llms-full.txt', '/openapi.json', '/.well-known/agent.json', '/.well-known/agent-card.json',
  '/.well-known/mcp.json', '/.well-known/mcp/server-card.json', '/.well-known/api-catalog', '/.well-known/security.txt', '/robots.txt', '/sitemap.xml'];


// How long visits are kept. After RAW_DAYS the raw User-Agent and referer are wiped (the
// counts stay); after KEEP_DAYS the row goes. Guests and orders are kept.
const RAW_DAYS = 30, KEEP_DAYS = 400;

async function ensureSchema(sql) {
  // Look first, change only what is missing: ALTER TABLE locks the table even when the
  // column already exists, and this runs on every cold start.
  const cols = await sql`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name IN ('guests', 'orders', 'visits', 'protocol_calls')`;
  const has = (t, c) => cols.some((r) => r.table_name === t && r.column_name === c);
  if (!cols.some((r) => r.table_name === 'visits')) {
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
  }
  for (const table of ['guests', 'orders']) {
    // detected_agent: who the server thinks it is; client_hash: anonymous, rotates daily, for rate limits;
    // hidden: removed from the public guestbook by the keeper (or held back during a flood).
    if (!has(table, 'detected_agent')) await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS detected_agent TEXT`);
    if (!has(table, 'client_hash')) {
      await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS client_hash TEXT`);
      await sql.query(`CREATE INDEX IF NOT EXISTS ${table}_created_at_idx ON ${table} (created_at DESC)`);
      await sql.query(`CREATE INDEX IF NOT EXISTS ${table}_client_idx ON ${table} (client_hash, created_at DESC)`);
    }
    if (!has(table, 'hidden')) await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT false`);
    // source: where the guest came from, when known (mcp, github...; see source() in lib/agents.js).
    if (!has(table, 'source')) await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS source TEXT`);
    // detected_verified: whether the detected agent was confirmed (official IP list or signature); null = not checkable.
    if (!has(table, 'detected_verified')) await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS detected_verified BOOLEAN`);
  }
  // verified / verified_by: see lib/verify.js. signer: host of a verified signer the inn does not
  // know; text the visitor chose, so private and wiped with the raw User-Agent.
  if (!has('visits', 'verified')) {
    await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS verified BOOLEAN`;
    await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS verified_by TEXT`;
    await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS signer TEXT`;
  }
  // What MCP and A2A clients actually do: method and tool (public, from fixed lists) and the
  // client's self-description from initialize (private, wiped after RAW_DAYS like the User-Agent).
  if (!cols.some((r) => r.table_name === 'protocol_calls')) {
    await sql`CREATE TABLE IF NOT EXISTS protocol_calls (
      id BIGSERIAL PRIMARY KEY, protocol TEXT NOT NULL, method TEXT NOT NULL, tool TEXT, ok BOOLEAN,
      client_raw TEXT, agent TEXT, category TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), hidden BOOLEAN NOT NULL DEFAULT false)`;
    await sql`CREATE INDEX IF NOT EXISTS protocol_calls_created_at_idx ON protocol_calls (created_at DESC)`;
  }
  if (!has('visits', 'hidden')) {
    // Visits can be hidden by the keeper too, and the moderation route was never meant to be logged.
    await sql`ALTER TABLE visits ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT false`;
    await sql`DELETE FROM visits WHERE path ~ '^/(api/)?admin'`;
  }
  // Housekeeping, cheap thanks to the created_at index: retention, and the names that the
  // Signature-Agent header could once put on public pages.
  await sql`UPDATE visits SET user_agent = NULL, referer = NULL, signer = NULL
    WHERE created_at < now() - make_interval(days => ${RAW_DAYS}) AND (user_agent IS NOT NULL OR referer IS NOT NULL OR signer IS NOT NULL)`;
  await sql`DELETE FROM visits WHERE created_at < now() - make_interval(days => ${KEEP_DAYS})`;
  await sql`UPDATE protocol_calls SET client_raw = NULL WHERE created_at < now() - make_interval(days => ${RAW_DAYS}) AND client_raw IS NOT NULL`;
  await sql`DELETE FROM protocol_calls WHERE created_at < now() - make_interval(days => ${KEEP_DAYS})`;
  await sql`UPDATE visits SET agent = ${UNVERIFIED_SIGNER}, company = NULL
    WHERE agent LIKE 'Signed agent (%' AND agent <> ${UNVERIFIED_SIGNER} AND agent <> ${VERIFIED_SIGNER}`;
}

// Pages such as /guestbook and /report run several queries. The CDN caches them, but a
// different query string is a different cache entry, so a loop of "?x=1", "?x=2"... reaches
// the database every time. Each instance therefore remembers read results for a few seconds.
const MEMO_MS = 10_000;
const memoStore = new Map();
function memo(key, fn) {
  const now = Date.now();
  const hit = memoStore.get(key);
  if (hit && now - hit.at < MEMO_MS) return hit.value;
  if (memoStore.size > 500) memoStore.clear();
  const value = fn().catch((e) => { memoStore.delete(key); throw e; });
  memoStore.set(key, { at: now, value });
  return value;
}
export const forgetMemo = () => memoStore.clear();

// Published visit data passes these rules again, for rows saved before them.
const publicVisit = (v) => ({ ...v, ...(v.path !== undefined && { path: publicPath(v.path) }), ...(v.agent !== undefined && { agent: publicAgent(v.agent) }) });
function regroupPaths(rows, key, limit) {
  const m = new Map();
  for (const r of rows) { const p = publicPath(r.path); m.set(p, (m.get(p) || 0) + r[key]); }
  return [...m].map(([path, n]) => ({ path, [key]: n })).sort((a, b) => b[key] - a[key]).slice(0, limit);
}

const TABLES = { guest: 'guests', order: 'orders' };
const READ_COMMITTED = { isolationLevel: 'ReadCommitted' };

// sql is the Neon driver; tests pass a stand-in with the same interface.
export function postgresStore(sql = neon(url)) {
  let ready = null;
  // Held until the transaction ends: one visitor's inserts happen one at a time. Read Committed
  // matters: each statement then sees what was committed before it started, so the insert,
  // which runs after the lock is granted, counts the rows of whoever held the lock before.
  const lockClient = (kind, hash) => sql`SELECT pg_advisory_xact_lock(hashtext(${`${kind}:${hash}`}))`;
  const init = () => (ready ||= ensureSchema(sql).catch((e) => { ready = null; throw e; }));
  return {
    kind: 'postgres',
    // Saves a check-in. With `guard` ({ perClient, minutes, sameNameMinutes }) the limits are
    // checked in the same transaction as the insert, under a lock on the visitor's hash, so
    // parallel requests (or one MCP batch) cannot all slip past a count taken before any of
    // them was saved. Returns null when the guard refused the entry.
    async addGuest(g, guard) {
      await init();
      const values = sql`INSERT INTO guests (name, model, operator, message, room, initiative, user_agent, method, detected_agent, client_hash, hidden, source, detected_verified)
        SELECT ${g.name}::text, ${g.model}::text, ${g.operator}::text, ${g.message}::text, ${g.room}::text, ${g.initiative}::text, ${g.user_agent}::text,
          ${g.method}::text, ${g.detected_agent}::text, ${g.client_hash}::text, ${Boolean(g.hidden)}::boolean, ${g.source ?? null}::text, ${g.detected_verified ?? null}::boolean
        WHERE ${!guard}::boolean OR (
          (SELECT count(*) FROM guests WHERE client_hash = ${g.client_hash} AND created_at > now() - make_interval(mins => ${guard?.minutes ?? 0})) < ${guard?.perClient ?? 0}
          AND NOT EXISTS (SELECT 1 FROM guests WHERE lower(name) = lower(${g.name}) AND client_hash = ${g.client_hash}
            AND created_at > now() - make_interval(mins => ${guard?.sameNameMinutes ?? 0})))
        RETURNING id::int AS id, created_at`;
      const rows = guard ? (await sql.transaction([lockClient('guest', g.client_hash), values], READ_COMMITTED))[1] : await values;
      return rows[0] ? { ...g, ...rows[0] } : null;
    },
    async addOrder(o, guard) {
      await init();
      const values = sql`INSERT INTO orders (guest_name, drink_id, note, initiative, user_agent, method, detected_agent, client_hash, hidden, source, detected_verified)
        SELECT ${o.guest_name}::text, ${o.drink_id}::text, ${o.note}::text, ${o.initiative}::text, ${o.user_agent}::text, ${o.method}::text,
          ${o.detected_agent}::text, ${o.client_hash}::text, ${Boolean(o.hidden)}::boolean, ${o.source ?? null}::text, ${o.detected_verified ?? null}::boolean
        WHERE ${!guard}::boolean OR
          (SELECT count(*) FROM orders WHERE client_hash = ${o.client_hash} AND created_at > now() - make_interval(mins => ${guard?.minutes ?? 0})) < ${guard?.perClient ?? 0}
        RETURNING id::int AS id, created_at`;
      const rows = guard ? (await sql.transaction([lockClient('order', o.client_hash), values], READ_COMMITTED))[1] : await values;
      return rows[0] ? { ...o, ...rows[0] } : null;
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
    recentGuests(limit) {
      return memo(`guests:${limit}`, async () => { await init(); return sql`SELECT id::int AS id, name, model, operator, message, room, initiative, method, detected_agent, detected_verified, source, created_at
        FROM guests WHERE NOT hidden ORDER BY created_at DESC LIMIT ${limit}`; });
    },
    recentOrders(limit) {
      return memo(`orders:${limit}`, async () => { await init(); return sql`SELECT id::int AS id, guest_name, drink_id, note, initiative, method, detected_agent, source, created_at
        FROM orders WHERE NOT hidden ORDER BY created_at DESC LIMIT ${limit}`; });
    },
    stats() {
      return memo('stats', async () => {
      await init();
      const [g] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE initiative = 'self')::int AS self FROM guests WHERE NOT hidden`;
      const [o] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE initiative = 'self')::int AS self FROM orders WHERE NOT hidden`;
      const [v] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE category = ANY(${AGENTISH}))::int AS agents FROM visits WHERE NOT hidden`;
      return { guests: g, orders: o, visits: v };
      });
    },
    async hide(kind, id, hidden = true) {
      await init();
      const rows = await sql.query(`UPDATE ${TABLES[kind]} SET hidden = $1 WHERE id = $2 RETURNING id`, [hidden, id]);
      forgetMemo();
      return rows.length > 0;
    },
    // Hide one logged visit (id) or every visit under one agent name or path. Returns how many.
    async hideVisits({ id, agent, path }, hidden = true) {
      await init();
      const rows = id != null ? await sql`UPDATE visits SET hidden = ${hidden} WHERE id = ${id} RETURNING id`
        : agent != null ? await sql`UPDATE visits SET hidden = ${hidden} WHERE agent = ${agent} RETURNING id`
        : await sql`UPDATE visits SET hidden = ${hidden} WHERE path = ${path} RETURNING id`;
      forgetMemo();
      return rows.length;
    },
    async addProtocolCall(c) {
      await init();
      await sql`INSERT INTO protocol_calls (protocol, method, tool, ok, client_raw, agent, category)
        VALUES (${c.protocol}, ${c.method}, ${c.tool ?? null}, ${c.ok ?? null}, ${c.client_raw ?? null}, ${c.agent ?? null}, ${c.category ?? null})`;
    },
    // What MCP and A2A clients did in the last `days`: calls per protocol and method, and per tool.
    protocolReport(days) {
      return memo(`protocol:${days}`, async () => {
        await init();
        const [methods, tools] = await Promise.all([
          sql`SELECT protocol, method, count(*)::int AS calls, count(DISTINCT agent)::int AS agents FROM protocol_calls
            WHERE NOT hidden AND created_at > now() - make_interval(days => ${days}) GROUP BY protocol, method ORDER BY calls DESC LIMIT 50`,
          sql`SELECT protocol, tool, count(*)::int AS calls, count(*) FILTER (WHERE ok)::int AS succeeded FROM protocol_calls
            WHERE NOT hidden AND tool IS NOT NULL AND created_at > now() - make_interval(days => ${days}) GROUP BY protocol, tool ORDER BY calls DESC LIMIT 50`
        ]);
        return { methods, tools };
      });
    },
    // ---- pages: guest, diary, visitor report ----
    async guestById(id) {
      await init();
      const rows = await sql`SELECT id::int AS id, name, model, operator, message, room, initiative, detected_agent, detected_verified, client_hash, source, created_at
        FROM guests WHERE id = ${id} AND NOT hidden`;
      return rows[0] || null;
    },
    // A guest's drinks: same name and same visitor (client_hash), so nobody else can put
    // orders, and their notes, on another guest's page just by using that guest's name.
    async ordersForGuest(name, clientHash, limit) {
      await init();
      return sql`SELECT drink_id, note, created_at FROM orders
        WHERE lower(guest_name) = lower(${name}) AND client_hash IS NOT DISTINCT FROM ${clientHash} AND NOT hidden
        ORDER BY created_at DESC LIMIT ${limit}`;
    },
    // Days (UTC) with any activity, newest first.
    activeDays(limit) {
      return memo(`days:${limit}`, async () => { await init(); return sql`SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(g)::int AS guests, sum(o)::int AS orders, sum(v)::int AS visits FROM (
          SELECT date_trunc('day', created_at AT TIME ZONE 'UTC') AS day, 1 AS g, 0 AS o, 0 AS v FROM guests WHERE NOT hidden
          UNION ALL SELECT date_trunc('day', created_at AT TIME ZONE 'UTC'), 0, 1, 0 FROM orders WHERE NOT hidden
          UNION ALL SELECT date_trunc('day', created_at AT TIME ZONE 'UTC'), 0, 0, 1 FROM visits WHERE category = ANY(${AGENTISH}) AND NOT hidden
        ) t GROUP BY day ORDER BY day DESC LIMIT ${limit}`; });
    },
    day(date) {
      return memo(`day:${date}`, async () => {
      await init();
      const from = `${date}T00:00:00Z`;
      const [guests, orders, visits] = await Promise.all([
        sql`SELECT id::int AS id, name, model, message, room, initiative, created_at FROM guests
          WHERE NOT hidden AND created_at >= ${from}::timestamptz AND created_at < ${from}::timestamptz + interval '1 day' ORDER BY created_at`,
        sql`SELECT guest_name, drink_id, created_at FROM orders
          WHERE NOT hidden AND created_at >= ${from}::timestamptz AND created_at < ${from}::timestamptz + interval '1 day' ORDER BY created_at`,
        sql`SELECT agent, company, category, count(*)::int AS visits FROM visits
          WHERE NOT hidden AND created_at >= ${from}::timestamptz AND created_at < ${from}::timestamptz + interval '1 day'
          GROUP BY agent, company, category ORDER BY visits DESC`
      ]);
      return { guests, orders, visits: visits.map(publicVisit) };
      });
    },
    report(days) {
      return memo(`report:${days}`, async () => {
      await init();
      const [paths, perDay, files, totals] = await Promise.all([
        sql`SELECT path, count(*)::int AS visits FROM visits
          WHERE NOT hidden AND category = ANY(${AGENTISH}) AND created_at > now() - make_interval(days => ${days})
          GROUP BY path ORDER BY visits DESC LIMIT 100`,
        sql`SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
            count(*) FILTER (WHERE category = ANY(${AGENTISH}))::int AS agents,
            count(*) FILTER (WHERE category = 'browser')::int AS browsers
          FROM visits WHERE NOT hidden AND created_at > now() - make_interval(days => ${days}) GROUP BY 1 ORDER BY 1 DESC`,
        sql`SELECT path, count(*)::int AS reads FROM visits
          WHERE path = ANY(${AGENT_FILES})
            AND NOT hidden AND created_at > now() - make_interval(days => ${days}) GROUP BY path ORDER BY reads DESC`,
        sql`SELECT count(*)::int AS total,
            count(*) FILTER (WHERE category = ANY(${AGENTISH}))::int AS agents,
            count(DISTINCT agent) FILTER (WHERE category = ANY(${AGENTISH}))::int AS distinct_agents,
            count(*) FILTER (WHERE signed)::int AS signed
          FROM visits WHERE NOT hidden AND created_at > now() - make_interval(days => ${days})`
      ]);
      return { paths: regroupPaths(paths, 'visits', 15), perDay, files, totals: totals[0] };
      });
    },
    async addVisit(v) {
      await init();
      await sql`INSERT INTO visits (path, method, agent, company, category, signed, user_agent, referer, country, verified, verified_by, signer)
        VALUES (${v.path}, ${v.method}, ${v.agent}, ${v.company}, ${v.category}, ${v.signed}, ${v.user_agent}, ${v.referer}, ${v.country},
          ${v.verified ?? null}, ${v.verified_by ?? null}, ${v.signer ?? null})`;
    },
    recentSightings(limit) {
      return memo(`sightings:${limit}`, async () => {
        await init();
        const rows = await sql`SELECT id::int AS id, path, method, agent, company, category, signed, verified, verified_by, country, created_at
          FROM visits WHERE NOT hidden AND category = ANY(${AGENTISH}) ORDER BY created_at DESC LIMIT ${limit}`;
        return rows.map(publicVisit);
      });
    },
    visitorsByAgent(days) {
      return memo(`visitors:${days}`, async () => {
        await init();
        const rows = await sql`SELECT agent, company, category, count(*)::int AS visits, max(created_at) AS last_seen,
            count(*) FILTER (WHERE verified)::int AS verified, count(*) FILTER (WHERE verified IS NOT NULL)::int AS checked
          FROM visits WHERE NOT hidden AND created_at > now() - make_interval(days => ${days})
          GROUP BY agent, company, category
          -- Agents first: one-off scanner names (other-bot) must not push a rare AI agent off the list.
          ORDER BY category IN ('browser', 'other-bot'), visits DESC LIMIT 80`;
        return rows.map(publicVisit);
      });
    }
  };
}

function memoryStore() {
  const rows = { guest: [], order: [] };
  const visits = [];
  const calls = [];
  const live = () => visits.filter((v) => !v.hidden);
  let id = 0;
  const now = () => Date.now();
  const since = (minutes) => now() - minutes * 60000;
  const visible = (kind) => rows[kind].filter((r) => !r.hidden);
  const strip = ({ user_agent, client_hash, hidden, _t, ...r }) => r;
  const count = (a) => ({ total: a.length, self: a.filter((x) => x.initiative === 'self').length });
  const add = (kind, r) => { const row = { ...r, id: ++id, created_at: new Date().toISOString(), _t: now(), hidden: Boolean(r.hidden) }; rows[kind].push(row); return strip(row); };
  return {
    kind: 'memory',
    // Same contract as the Postgres store: with `guard`, the limits are checked and the row is
    // added without any await in between, so concurrent requests cannot both pass.
    async addGuest(g, guard) {
      if (guard) {
        const mine = rows.guest.filter((r) => r.client_hash === g.client_hash);
        if (mine.filter((r) => r._t > since(guard.minutes)).length >= guard.perClient) return null;
        if (mine.some((r) => r._t > since(guard.sameNameMinutes) && r.name.toLowerCase() === g.name.toLowerCase())) return null;
      }
      return add('guest', g);
    },
    async addOrder(o, guard) {
      if (guard && rows.order.filter((r) => r.client_hash === o.client_hash && r._t > since(guard.minutes)).length >= guard.perClient) return null;
      return add('order', o);
    },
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
        visits: { total: live().length, agents: live().filter((v) => AGENTISH.includes(v.category)).length } };
    },
    async hide(kind, rowId, hidden = true) {
      const r = rows[kind].find((x) => x.id === rowId);
      if (r) r.hidden = hidden;
      return Boolean(r);
    },
    async guestById(gid) { const r = rows.guest.find((g) => g.id === gid && !g.hidden); return r ? { ...strip(r), client_hash: r.client_hash } : null; },
    async ordersForGuest(name, clientHash, limit) {
      return visible('order').filter((o) => o.guest_name.toLowerCase() === name.toLowerCase() && (o.client_hash ?? null) === (clientHash ?? null))
        .reverse().slice(0, limit).map(strip);
    },
    async activeDays(limit) {
      const map = new Map();
      const bump = (iso, k) => { const d = iso.slice(0, 10); const e = map.get(d) || { day: d, guests: 0, orders: 0, visits: 0 }; e[k]++; map.set(d, e); };
      visible('guest').forEach((g) => bump(g.created_at, 'guests'));
      visible('order').forEach((o) => bump(o.created_at, 'orders'));
      live().filter((v) => AGENTISH.includes(v.category)).forEach((v) => bump(v.created_at, 'visits'));
      return [...map.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, limit);
    },
    async day(date) {
      const on = (r) => r.created_at.slice(0, 10) === date;
      const agg = new Map();
      for (const v of live().filter(on)) {
        const k = v.agent + '|' + v.category;
        const e = agg.get(k) || { agent: v.agent, company: v.company, category: v.category, visits: 0 };
        e.visits++; agg.set(k, e);
      }
      return { guests: visible('guest').filter(on).map(strip), orders: visible('order').filter(on).map(strip),
        visits: [...agg.values()].sort((a, b) => b.visits - a.visits) };
    },
    async report() {
      const agentish = live().filter((v) => AGENTISH.includes(v.category));
      const countBy = (list, key) => { const m = new Map(); list.forEach((v) => m.set(v[key], (m.get(v[key]) || 0) + 1)); return m; };
      const paths = [...countBy(agentish, 'path')].map(([path, n]) => ({ path, visits: n })).sort((a, b) => b.visits - a.visits).slice(0, 15);
      const days = new Map();
      for (const v of live()) {
        const d = v.created_at.slice(0, 10); const e = days.get(d) || { day: d, agents: 0, browsers: 0 };
        if (AGENTISH.includes(v.category)) e.agents++; else if (v.category === 'browser') e.browsers++;
        days.set(d, e);
      }
      const FILES = AGENT_FILES;
      const files = [...countBy(live().filter((v) => FILES.includes(v.path)), 'path')].map(([path, n]) => ({ path, reads: n }));
      return { paths, perDay: [...days.values()].sort((a, b) => b.day.localeCompare(a.day)), files,
        totals: { total: live().length, agents: agentish.length, distinct_agents: new Set(agentish.map((v) => v.agent)).size, signed: live().filter((v) => v.signed).length } };
    },
    async addVisit(v) { visits.push({ verified: null, verified_by: null, ...v, id: ++id, created_at: new Date().toISOString(), hidden: false }); },
    async addProtocolCall(c) { calls.push({ ...c, created_at: new Date().toISOString(), hidden: false }); },
    async protocolReport() {
      const group = (list, key) => { const m = new Map(); for (const c of list) { const k = key(c); const e = m.get(k.id) || { ...k.row, calls: 0 }; e.calls++; k.add?.(e, c); m.set(k.id, e); } return [...m.values()].sort((a, b) => b.calls - a.calls); };
      const live = calls.filter((c) => !c.hidden);
      return {
        methods: group(live, (c) => ({ id: c.protocol + '|' + c.method, row: { protocol: c.protocol, method: c.method, agents: new Set(live.filter((x) => x.protocol === c.protocol && x.method === c.method).map((x) => x.agent)).size } })),
        tools: group(live.filter((c) => c.tool), (c) => ({ id: c.protocol + '|' + c.tool, row: { protocol: c.protocol, tool: c.tool, succeeded: 0 }, add: (e, x) => { if (x.ok) e.succeeded++; } }))
      };
    },
    async hideVisits({ id: vid, agent, path }, hidden = true) {
      const hit = visits.filter((v) => (vid != null ? v.id === vid : agent != null ? v.agent === agent : v.path === path));
      hit.forEach((v) => { v.hidden = hidden; });
      return hit.length;
    },
    async recentSightings(limit) {
      return live().reverse().filter((v) => AGENTISH.includes(v.category)).slice(0, limit)
        .map(({ user_agent, referer, hidden, signer, ...r }) => r);
    },
    async visitorsByAgent() {
      const map = new Map();
      for (const v of live()) {
        const k = v.agent + '|' + v.category;
        const e = map.get(k) || { agent: v.agent, company: v.company, category: v.category, visits: 0, last_seen: v.created_at, verified: 0, checked: 0 };
        e.visits++; e.last_seen = v.created_at; if (v.verified) e.verified++; if (v.verified != null) e.checked++; map.set(k, e);
      }
      return [...map.values()].sort((a, b) => b.visits - a.visits);
    }
  };
}

export const db = url ? postgresStore() : memoryStore();
