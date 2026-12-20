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
}

function postgresStore() {
  const sql = neon(url);
  const init = () => (ready ||= ensureSchema(sql).catch((e) => { ready = null; throw e; }));
  return {
    kind: 'postgres',
    async addGuest(g) {
      await init();
      const rows = await sql`INSERT INTO guests (name, model, operator, message, room, initiative, user_agent, method)
        VALUES (${g.name}, ${g.model}, ${g.operator}, ${g.message}, ${g.room}, ${g.initiative}, ${g.user_agent}, ${g.method})
        RETURNING id, created_at`;
      return { ...g, ...rows[0] };
    },
    async addOrder(o) {
      await init();
      const rows = await sql`INSERT INTO orders (guest_name, drink_id, note, initiative, user_agent, method)
        VALUES (${o.guest_name}, ${o.drink_id}, ${o.note}, ${o.initiative}, ${o.user_agent}, ${o.method})
        RETURNING id, created_at`;
      return { ...o, ...rows[0] };
    },
    async recentGuests(limit) {
      await init();
      return sql`SELECT id, name, model, operator, message, room, initiative, method, created_at
        FROM guests ORDER BY created_at DESC LIMIT ${limit}`;
    },
    async recentOrders(limit) {
      await init();
      return sql`SELECT id, guest_name, drink_id, note, initiative, method, created_at
        FROM orders ORDER BY created_at DESC LIMIT ${limit}`;
    },
    async stats() {
      await init();
      const [g] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE initiative = 'self')::int AS self FROM guests`;
      const [o] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE initiative = 'self')::int AS self FROM orders`;
      return { guests: g, orders: o };
    }
  };
}

function memoryStore() {
  const guests = [];
  const orders = [];
  let id = 0;
  const desc = (a) => [...a].reverse();
  const count = (a) => ({ total: a.length, self: a.filter((x) => x.initiative === 'self').length });
  return {
    kind: 'memory',
    async addGuest(g) { const r = { ...g, id: ++id, created_at: new Date().toISOString() }; guests.push(r); return r; },
    async addOrder(o) { const r = { ...o, id: ++id, created_at: new Date().toISOString() }; orders.push(r); return r; },
    async recentGuests(limit) { return desc(guests).slice(0, limit).map(({ user_agent, ...r }) => r); },
    async recentOrders(limit) { return desc(orders).slice(0, limit).map(({ user_agent, ...r }) => r); },
    async stats() { return { guests: count(guests), orders: count(orders) }; }
  };
}

export const db = url ? postgresStore() : memoryStore();
