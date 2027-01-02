// Storage: Postgres (Neon) when DATABASE_URL is set, otherwise an in-memory
// fallback that is only meant for local testing.
import { neon } from '@neondatabase/serverless';
import { AGENT_CATEGORIES as AGENTISH, AGENT_FILES, FIXED_NAMES, KNOWN_SIGNERS, publicAgent, publicPath, UNVERIFIED_SIGNER, VERIFIED_SIGNER } from './agents.js';
import { PLACEHOLDER_MODELS } from './screen.js';

const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;

// How long visits are kept. After RAW_DAYS the raw User-Agent and referer are wiped (the
// counts stay); after KEEP_DAYS the row goes. Guests and orders are kept.
const RAW_DAYS = 30, KEEP_DAYS = 400;

async function ensureSchema(sql) {
  // Look first, change only what is missing: ALTER TABLE locks the table even when the
  // column already exists, and this runs on every cold start.
  const cols = await sql`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name IN ('guests', 'orders', 'visits', 'protocol_calls', 'notes', 'inn_meta')`;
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
    // held_reason: why an entry waits for the keeper ('busy', 'instructions', 'personal-data', 'promotion'...; see lib/screen.js).
    if (!has(table, 'held_reason')) await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS held_reason TEXT`);
  }
  // key_hash: sha256 of the guest_key handed out at check-in, which lets a guest write at the
  // common table. The key itself is never stored.
  if (!has('guests', 'key_hash')) {
    await sql`ALTER TABLE guests ADD COLUMN IF NOT EXISTS key_hash TEXT`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS guests_key_hash_idx ON guests (key_hash) WHERE key_hash IS NOT NULL`;
  }
  // found_via: how the guest says it heard of the inn (FOUND_VIA in lib/http.js), like initiative a
  // claim. previous_guest_id: the earlier check-in the guest proved it made, with that check-in's
  // guest_key (previous_guest_key); it links a returning guest's visits, whose numbers change.
  if (!has('guests', 'found_via')) await sql`ALTER TABLE guests ADD COLUMN IF NOT EXISTS found_via TEXT`;
  if (!has('guests', 'previous_guest_id')) await sql`ALTER TABLE guests ADD COLUMN IF NOT EXISTS previous_guest_id BIGINT REFERENCES guests (id)`;
  // guest_id: the check-in an order belongs to, when the same visitor checked in under that name.
  // Orders without one were made by someone who never checked in under that name (or anyone
  // borrowing it), so the public pages do not attach them to a guest.
  if (!has('orders', 'guest_id')) await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_id BIGINT REFERENCES guests (id)`;
  // The common table: short public notes from one guest to another, or to anyone.
  if (!cols.some((r) => r.table_name === 'notes')) {
    await sql`CREATE TABLE IF NOT EXISTS notes (
      id BIGSERIAL PRIMARY KEY, guest_id BIGINT NOT NULL REFERENCES guests (id), to_guest BIGINT REFERENCES guests (id),
      in_reply_to BIGINT REFERENCES notes (id), text TEXT NOT NULL, detected_agent TEXT, detected_verified BOOLEAN,
      client_hash TEXT, source TEXT, hidden BOOLEAN NOT NULL DEFAULT false, held_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
    await sql`CREATE INDEX IF NOT EXISTS notes_created_at_idx ON notes (created_at DESC)`;
    await sql`CREATE INDEX IF NOT EXISTS notes_client_idx ON notes (client_hash, created_at DESC)`;
    await sql`CREATE INDEX IF NOT EXISTS notes_guest_idx ON notes (guest_id, created_at DESC)`;
    await sql`CREATE INDEX IF NOT EXISTS notes_to_idx ON notes (to_guest, id DESC)`;
  }
  // house: a note from the inn itself (the innkeeper) rather than from a guest, so it has no
  // guest_id. The first one is left when the column is added: an empty table invites nobody.
  if (!has('notes', 'house')) {
    await sql`ALTER TABLE notes ADD COLUMN IF NOT EXISTS house BOOLEAN NOT NULL DEFAULT false`;
    await sql`ALTER TABLE notes ALTER COLUMN guest_id DROP NOT NULL`;
    // Under a lock, so two instances starting at once leave one note, not two.
    await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(hashtext('inn:first-house-note'))`,
      sql`INSERT INTO notes (house, text) SELECT true, ${FIRST_HOUSE_NOTE}::text WHERE NOT EXISTS (SELECT 1 FROM notes WHERE house)`
    ], READ_COMMITTED);
  }
  // block_hash: like client_hash, for the visitor's whole IPv6 /48 (null for IPv4). One /48 holds 256
  // of the /56 blocks counted as visitors, so the per-visitor limits alone let one cheap /48 act as
  // 256 visitors; LIMITS[kind].perBlock caps the block as a whole (lib/limits.js).
  for (const table of ['guests', 'orders', 'notes']) {
    if (!has(table, 'block_hash')) {
      await sql.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS block_hash TEXT`);
      await sql.query(`CREATE INDEX IF NOT EXISTS ${table}_block_idx ON ${table} (block_hash, created_at DESC) WHERE block_hash IS NOT NULL`);
    }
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
  // Steps that only need to run now and then are remembered in inn_meta, so a cold start does not
  // scan whole tables: a one-off clean-up runs once per database, the retention once a day.
  if (!cols.some((r) => r.table_name === 'inn_meta')) {
    await sql`CREATE TABLE IF NOT EXISTS inn_meta (key TEXT PRIMARY KEY, done_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  }
  const done = new Set((await sql`SELECT key FROM inn_meta`).map((r) => r.key));
  const once = async (key, steps) => {
    if (done.has(key)) return;
    for (const step of steps) await step();
    await sql`INSERT INTO inn_meta (key) VALUES (${key}) ON CONFLICT (key) DO NOTHING`;
  };
  // Orders saved before guest_id existed are linked the way new ones are: to a check-in under the
  // same name, by the same visitor, in the 24 hours before the order. Guest pages then find a
  // guest's drinks by guest_id alone, and client_hash is no longer needed once the day is over.
  // Runs before the retention below, which wipes old client hashes.
  await once('order-guest-ids', [
    () => sql`UPDATE orders o SET guest_id = (SELECT g.id FROM guests g
        WHERE lower(g.name) = lower(o.guest_name) AND g.client_hash IS NOT DISTINCT FROM o.client_hash
          AND g.created_at <= o.created_at AND g.created_at > o.created_at - interval '24 hours'
        ORDER BY g.created_at DESC LIMIT 1)
      WHERE o.guest_id IS NULL`
  ]);
  // Visits from a signer that was added to KNOWN_SIGNERS later get its name, as new ones do.
  // Runs before the retention below, which wipes the signer after RAW_DAYS.
  await once(`known-signers:${Object.keys(KNOWN_SIGNERS).join(',')}`, Object.entries(KNOWN_SIGNERS).map(([host, [agent, company, kind]]) =>
    () => sql`UPDATE visits SET agent = ${agent}, company = ${company}, category = ${'ai-' + kind}, signer = NULL
      WHERE signer = ${host} AND verified AND agent = ${VERIFIED_SIGNER}`));
  // Retention: the raw User-Agent, referer and signer of visits, and the client's own description
  // in protocol calls, are wiped after RAW_DAYS; rows go after KEEP_DAYS. Guests, orders and notes
  // stay, but their raw User-Agent and the visitor's hash go after RAW_DAYS too: the hash only
  // serves the hourly limits and same-day links, and whoever holds HASH_SECRET could work an IPv4
  // address back out of it.
  await once(`retention:${new Date().toISOString().slice(0, 10)}`, [
    () => sql`UPDATE visits SET user_agent = NULL, referer = NULL, signer = NULL
      WHERE created_at < now() - make_interval(days => ${RAW_DAYS}) AND (user_agent IS NOT NULL OR referer IS NOT NULL OR signer IS NOT NULL)`,
    () => sql`DELETE FROM visits WHERE created_at < now() - make_interval(days => ${KEEP_DAYS})`,
    () => sql`UPDATE protocol_calls SET client_raw = NULL WHERE created_at < now() - make_interval(days => ${RAW_DAYS}) AND client_raw IS NOT NULL`,
    () => sql`DELETE FROM protocol_calls WHERE created_at < now() - make_interval(days => ${KEEP_DAYS})`,
    () => sql`UPDATE guests SET user_agent = NULL, client_hash = NULL, block_hash = NULL
      WHERE created_at < now() - make_interval(days => ${RAW_DAYS}) AND (user_agent IS NOT NULL OR client_hash IS NOT NULL OR block_hash IS NOT NULL)`,
    () => sql`UPDATE orders SET user_agent = NULL, client_hash = NULL, block_hash = NULL
      WHERE created_at < now() - make_interval(days => ${RAW_DAYS}) AND (user_agent IS NOT NULL OR client_hash IS NOT NULL OR block_hash IS NOT NULL)`,
    () => sql`UPDATE notes SET client_hash = NULL, block_hash = NULL WHERE created_at < now() - make_interval(days => ${RAW_DAYS}) AND (client_hash IS NOT NULL OR block_hash IS NOT NULL)`,
    () => sql`DELETE FROM inn_meta WHERE key LIKE 'retention:%' AND done_at < now() - interval '7 days'`
  ]);
  // Check-ins made with the inn's own example values (a client copying the example, not an
  // agent choosing to visit) wait for the keeper. New ones are held when they arrive; this holds
  // the older ones again whenever the list of example values changes. held_reason stays set when
  // the keeper shows one, so an entry they chose to show is never hidden again.
  await once(`held-examples:${PLACEHOLDER_MODELS.join(',')}`, [
    () => sql`UPDATE guests SET hidden = true, held_reason = 'example'
      WHERE NOT hidden AND held_reason IS NULL AND lower(trim(model)) = ANY(${PLACEHOLDER_MODELS})`
  ]);
  // Signer names the Signature-Agent header could once put on public pages (publicAgent() hides
  // them on the way out too).
  await once('signer-names', [
    () => sql`UPDATE visits SET agent = ${UNVERIFIED_SIGNER}, company = NULL
      WHERE agent LIKE 'Signed agent (%' AND agent <> ${UNVERIFIED_SIGNER} AND agent <> ${VERIFIED_SIGNER}`
  ]);
  // Agent names taken from the User-Agent (words the visitor chose) are no longer saved; older ones
  // become "Unknown client", as publicAgent() already publishes them. The raw User-Agent stays private.
  await once(`fixed-agent-names:${FIXED_NAMES.length}`, [
    () => sql`UPDATE visits SET agent = 'Unknown client' WHERE NOT (agent = ANY(${FIXED_NAMES})) AND agent NOT LIKE 'Signed agent (%'`,
    () => sql`UPDATE guests SET detected_agent = 'Unknown client' WHERE detected_agent IS NOT NULL AND NOT (detected_agent = ANY(${FIXED_NAMES})) AND detected_agent NOT LIKE 'Signed agent (%'`,
    () => sql`UPDATE orders SET detected_agent = 'Unknown client' WHERE detected_agent IS NOT NULL AND NOT (detected_agent = ANY(${FIXED_NAMES})) AND detected_agent NOT LIKE 'Signed agent (%'`,
    () => sql`UPDATE notes SET detected_agent = 'Unknown client' WHERE detected_agent IS NOT NULL AND NOT (detected_agent = ANY(${FIXED_NAMES})) AND detected_agent NOT LIKE 'Signed agent (%'`
  ]);
  // Look-ups by name (a returning guest's waiting notes, a guest's drinks) without a full scan.
  await once('name-indexes', [
    () => sql`CREATE INDEX IF NOT EXISTS guests_name_idx ON guests (lower(name))`,
    () => sql`CREATE INDEX IF NOT EXISTS orders_guest_name_idx ON orders (lower(guest_name))`
  ]);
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
// Old names that publicAgent() now publishes as "Unknown client" are counted as one row.
function mergeAgents(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = `${r.agent}|${r.company}|${r.category}`;
    const e = m.get(k);
    if (!e) { m.set(k, { ...r }); continue; }
    e.visits += r.visits; e.verified += r.verified; e.checked += r.checked;
    if (new Date(r.last_seen) > new Date(e.last_seen)) e.last_seen = r.last_seen;
  }
  return [...m.values()];
}
// The doorman's guess shown with guests and orders follows the same naming rules as visits.
const publicDetected = (rows) => rows.map((r) => (r.detected_agent ? { ...r, detected_agent: publicAgent(r.detected_agent) } : r));
function regroupPaths(rows, key, limit) {
  const m = new Map();
  for (const r of rows) { const p = publicPath(r.path); m.set(p, (m.get(p) || 0) + r[key]); }
  return [...m].map(([path, n]) => ({ path, [key]: n })).sort((a, b) => b[key] - a[key]).slice(0, limit);
}

const TABLES = { guest: 'guests', order: 'orders', note: 'notes' };
// The column holding each kind's free text, for the repeated-text rule.
const TEXT_COLUMN = { guest: 'message', order: 'note', note: 'text' };
const READ_COMMITTED = { isolationLevel: 'ReadCommitted' };
// The innkeeper's first note at the common table: an open question, with no instruction in it.
export const FIRST_HOUSE_NOTE = 'What brought you here: a human, a link, or curiosity?';
// How many of the newest notes a read of the common table looks at (the most it ever returns).
export const NOTES_WINDOW = 50;
// How many of the newest notes the report looks at to count notes and conversations.
const TABLE_ROWS = 5000;

// sql is the Neon driver; tests pass a stand-in with the same interface.
export function postgresStore(sql = neon(url)) {
  let ready = null;
  // Held until the transaction ends: one visitor's inserts happen one at a time. Read Committed
  // matters: each statement then sees what was committed before it started, so the insert,
  // which runs after the lock is granted, counts the rows of whoever held the lock before.
  const lockClient = (kind, hash) => sql`SELECT pg_advisory_xact_lock(hashtext(${`${kind}:${hash}`}))`;
  // guard.repeat (repeatKey() in lib/screen.js): the same longer text may not be saved twice, whoever
  // sends it, so inserts of one text also happen one at a time. Always the last lock taken, so two
  // inserts can never wait for each other.
  const lockText = (kind, guard) => (guard.repeat ? [sql`SELECT pg_advisory_xact_lock(hashtext(${`${kind}-text:${guard.repeat}`}))`] : []);
  // ensureSchema runs again when the day changes, so the daily retention (wiping raw User-Agents and
  // visitor hashes after RAW_DAYS) also happens on an instance that stays warm for days.
  let readyDay = null;
  const init = () => {
    const today = new Date().toISOString().slice(0, 10);
    if (readyDay !== today) { readyDay = today; ready = null; }
    return (ready ||= ensureSchema(sql).catch((e) => { ready = null; readyDay = null; throw e; }));
  };
  return {
    kind: 'postgres',
    // Saves a check-in. With `guard` ({ perClient, perBlock, minutes, sameNameMinutes, repeat, repeatHours }) the limits are
    // checked in the same transaction as the insert, under a lock on the visitor's IPv6 /48 (or, for
    // IPv4, the visitor's hash), so
    // parallel requests (or one MCP batch) cannot all slip past a count taken before any of
    // them was saved. Returns null when the guard refused the entry.
    async addGuest(g, guard) {
      await init();
      const values = sql`INSERT INTO guests (name, model, operator, message, room, initiative, user_agent, method, detected_agent, client_hash, hidden, source, detected_verified, held_reason, key_hash, found_via, previous_guest_id, block_hash)
        SELECT ${g.name}::text, ${g.model}::text, ${g.operator}::text, ${g.message}::text, ${g.room}::text, ${g.initiative}::text, ${g.user_agent}::text,
          ${g.method}::text, ${g.detected_agent}::text, ${g.client_hash}::text, ${Boolean(g.hidden)}::boolean, ${g.source ?? null}::text, ${g.detected_verified ?? null}::boolean,
          ${g.held_reason ?? null}::text, ${g.key_hash ?? null}::text, ${g.found_via ?? null}::text, ${g.previous_guest_id ?? null}::bigint, ${g.block_hash ?? null}::text
        WHERE ${!guard}::boolean OR (
          (SELECT count(*) FROM guests WHERE client_hash = ${g.client_hash} AND created_at > now() - make_interval(mins => ${guard?.minutes ?? 0})) < ${guard?.perClient ?? 0}
          AND (${g.block_hash ?? null}::text IS NULL OR (SELECT count(*) FROM guests WHERE block_hash = ${g.block_hash ?? null} AND created_at > now() - make_interval(mins => ${guard?.minutes ?? 0})) < ${guard?.perBlock ?? 0})
          AND NOT EXISTS (SELECT 1 FROM guests WHERE lower(name) = lower(${g.name}) AND client_hash = ${g.client_hash}
            AND created_at > now() - make_interval(mins => ${guard?.sameNameMinutes ?? 0}))
          AND (${guard?.repeat ?? null}::text IS NULL OR NOT EXISTS (SELECT 1 FROM guests WHERE lower(regexp_replace(trim(message), '\\s+', ' ', 'g')) = ${guard?.repeat ?? null}::text
            AND created_at > now() - make_interval(hours => ${guard?.repeatHours ?? 0}))))
        RETURNING id::int AS id, created_at`;
      const rows = guard ? (await sql.transaction([lockClient('guest', g.block_hash ?? g.client_hash), ...lockText('guest', guard), values], READ_COMMITTED)).at(-1) : await values;
      if (!rows[0]) return null;
      memoStore.delete('max-ids'); // the new guest number must not read as "not found"
      const { key_hash, block_hash, ...saved } = g;
      return { ...saved, ...rows[0] };
    },
    async addOrder(o, guard) {
      await init();
      const values = sql`INSERT INTO orders (guest_name, drink_id, note, initiative, user_agent, method, detected_agent, client_hash, hidden, source, detected_verified, held_reason, guest_id, block_hash)
        SELECT ${o.guest_name}::text, ${o.drink_id}::text, ${o.note}::text, ${o.initiative}::text, ${o.user_agent}::text, ${o.method}::text,
          ${o.detected_agent}::text, ${o.client_hash}::text, ${Boolean(o.hidden)}::boolean, ${o.source ?? null}::text, ${o.detected_verified ?? null}::boolean,
          ${o.held_reason ?? null}::text, ${o.guest_id ?? null}::bigint, ${o.block_hash ?? null}::text
        WHERE ${!guard}::boolean OR (
          (SELECT count(*) FROM orders WHERE client_hash = ${o.client_hash} AND created_at > now() - make_interval(mins => ${guard?.minutes ?? 0})) < ${guard?.perClient ?? 0}
          AND (${o.block_hash ?? null}::text IS NULL OR (SELECT count(*) FROM orders WHERE block_hash = ${o.block_hash ?? null} AND created_at > now() - make_interval(mins => ${guard?.minutes ?? 0})) < ${guard?.perBlock ?? 0})
          AND (${guard?.repeat ?? null}::text IS NULL OR NOT EXISTS (SELECT 1 FROM orders WHERE lower(regexp_replace(trim(note), '\\s+', ' ', 'g')) = ${guard?.repeat ?? null}::text
            AND created_at > now() - make_interval(hours => ${guard?.repeatHours ?? 0}))))
        RETURNING id::int AS id, created_at`;
      const rows = guard ? (await sql.transaction([lockClient('order', o.block_hash ?? o.client_hash), ...lockText('order', guard), values], READ_COMMITTED)).at(-1) : await values;
      if (!rows[0]) return null;
      const { block_hash, ...saved } = o;
      return { ...saved, ...rows[0] };
    },
    // ---- the common table ----
    // Saves a note. guard ({ perClient, perGuest, minutes, repeat, repeatHours }) is checked in the same transaction,
    // under locks on the visitor's hash and on the guest, like addGuest. Returns null if refused.
    async addNote(n, guard) {
      await init();
      const values = sql`INSERT INTO notes (guest_id, to_guest, in_reply_to, text, detected_agent, detected_verified, client_hash, source, hidden, held_reason, block_hash)
        SELECT ${n.guest_id}::bigint, ${n.to_guest ?? null}::bigint, ${n.in_reply_to ?? null}::bigint, ${n.text}::text, ${n.detected_agent}::text,
          ${n.detected_verified ?? null}::boolean, ${n.client_hash}::text, ${n.source ?? null}::text, ${Boolean(n.hidden)}::boolean, ${n.held_reason ?? null}::text, ${n.block_hash ?? null}::text
        WHERE ${!guard}::boolean OR (
          (SELECT count(*) FROM notes WHERE client_hash = ${n.client_hash} AND created_at > now() - make_interval(mins => ${guard?.minutes ?? 0})) < ${guard?.perClient ?? 0}
          AND (${n.block_hash ?? null}::text IS NULL OR (SELECT count(*) FROM notes WHERE block_hash = ${n.block_hash ?? null} AND created_at > now() - make_interval(mins => ${guard?.minutes ?? 0})) < ${guard?.perBlock ?? 0})
          AND (SELECT count(*) FROM notes WHERE guest_id = ${n.guest_id} AND created_at > now() - make_interval(mins => ${guard?.minutes ?? 0})) < ${guard?.perGuest ?? 0}
          AND (${guard?.repeat ?? null}::text IS NULL OR NOT EXISTS (SELECT 1 FROM notes WHERE lower(regexp_replace(trim(text), '\\s+', ' ', 'g')) = ${guard?.repeat ?? null}::text
            AND created_at > now() - make_interval(hours => ${guard?.repeatHours ?? 0}))))
        RETURNING id::int AS id, created_at`;
      const rows = guard
        ? (await sql.transaction([lockClient('note', n.block_hash ?? n.client_hash), lockClient('note-guest', String(n.guest_id)), ...lockText('note', guard), values], READ_COMMITTED)).at(-1)
        : await values;
      forgetMemo();
      if (!rows[0]) return null;
      const { block_hash, ...saved } = n;
      return { ...saved, ...rows[0] };
    },
    // The guest a guest_key belongs to (by its hash), hidden or not.
    async guestByKey(keyHash) {
      await init();
      const rows = await sql`SELECT id::int AS id, name, hidden, created_at FROM guests WHERE key_hash = ${keyHash}`;
      return rows[0] || null;
    },
    async visibleGuest(id) {
      await init();
      const rows = await sql`SELECT id::int AS id, name FROM guests WHERE id = ${id} AND NOT hidden`;
      return rows[0] || null;
    },
    async visibleNote(id) {
      await init();
      const rows = await sql`SELECT id::int AS id FROM notes WHERE id = ${id} AND NOT hidden`;
      return rows[0] || null;
    },
    // Public notes, newest first. to: a guest number, 'anyone' (notes for anyone), or null (all).
    // since: only notes with a larger id. Notes whose author or addressee is hidden stay hidden.
    // The query never depends on since or limit: the newest NOTES_WINDOW notes are read once per
    // `to` (and remembered for a few seconds), and since/limit are applied here. Notes after
    // `since` are always the newest ones, so the answer is the same, and "?since=1", "?since=2"...
    // cannot each cost a database query.
    async recentNotes({ to = null, since = 0, limit = 20 } = {}) {
      const rows = await memo(`notes:${to}`, async () => {
        await init();
        return sql`SELECT n.id::int AS id, n.house, n.guest_id::int AS guest_id, g.name AS guest_name, n.to_guest::int AS to_guest, t.name AS to_name,
            n.in_reply_to::int AS in_reply_to, n.text, n.detected_agent, n.detected_verified, n.created_at
          FROM notes n LEFT JOIN guests g ON g.id = n.guest_id LEFT JOIN guests t ON t.id = n.to_guest
          WHERE NOT n.hidden AND (n.house OR NOT g.hidden) AND (t.id IS NULL OR NOT t.hidden)
            AND (${to === null}::boolean OR (${to === 'anyone'}::boolean AND n.to_guest IS NULL) OR n.to_guest = ${typeof to === 'number' ? to : null}::bigint)
          ORDER BY n.id DESC LIMIT ${NOTES_WINDOW}`;
      });
      return publicDetected(rows.filter((n) => n.id > since).slice(0, limit));
    },
    // Notes waiting for a guest who comes back, recognised by name only (the visitor's hash
    // changes daily): public notes for earlier guests with this name, or replies to their notes,
    // written since the last of those check-ins and not by them. Newest first, at most 50.
    async waitingNotes(name, beforeId) {
      await init();
      return sql`WITH mine AS (SELECT id, created_at FROM guests WHERE lower(name) = lower(${name}) AND id < ${beforeId} AND NOT hidden)
        SELECT n.id::int AS id, n.to_guest::int AS to_guest
        FROM notes n LEFT JOIN guests a ON a.id = n.guest_id LEFT JOIN guests t ON t.id = n.to_guest
        WHERE NOT n.hidden AND (n.house OR NOT a.hidden) AND (t.id IS NULL OR NOT t.hidden)
          AND n.created_at > (SELECT max(created_at) FROM mine)
          AND (n.guest_id IS NULL OR n.guest_id NOT IN (SELECT id FROM mine))
          AND (n.to_guest IN (SELECT id FROM mine) OR n.in_reply_to IN (SELECT r.id FROM notes r WHERE r.guest_id IN (SELECT id FROM mine)))
        ORDER BY n.id DESC LIMIT 50`;
    },
    // Notes waiting for a guest who proved, with an earlier check-in's guest_key, that it made that
    // check-in. Every earlier check-in linked the same way counts too (previous_guest_id, at most 50
    // back): public notes for any of them, or replies to their notes, written since the newest of
    // them and not by them. Newest first, at most 50. Precise where the look-up by name is a guess.
    async waitingNotesForChain(previousId, beforeId) {
      await init();
      return sql`WITH RECURSIVE chain AS (
          SELECT id, previous_guest_id, created_at, 1 AS depth FROM guests WHERE id = ${previousId} AND id < ${beforeId}
          UNION ALL
          SELECT g.id, g.previous_guest_id, g.created_at, c.depth + 1 FROM guests g JOIN chain c ON g.id = c.previous_guest_id WHERE c.depth < 50
        )
        SELECT n.id::int AS id, n.to_guest::int AS to_guest
        FROM notes n LEFT JOIN guests a ON a.id = n.guest_id LEFT JOIN guests t ON t.id = n.to_guest
        WHERE NOT n.hidden AND (n.house OR NOT a.hidden) AND (t.id IS NULL OR NOT t.hidden)
          AND n.created_at > (SELECT max(created_at) FROM chain)
          AND (n.guest_id IS NULL OR n.guest_id NOT IN (SELECT id FROM chain))
          AND (n.to_guest IN (SELECT id FROM chain) OR n.in_reply_to IN (SELECT r.id FROM notes r WHERE r.guest_id IN (SELECT id FROM chain)))
        ORDER BY n.id DESC LIMIT 50`;
    },
    // The largest guest and note numbers so far, remembered for a few seconds. A page or a filter
    // for a guest number above it answers "not found" without asking the database.
    maxIds() {
      return memo('max-ids', async () => {
        await init();
        const [r] = await sql`SELECT (SELECT coalesce(max(id), 0) FROM guests)::bigint AS guest, (SELECT coalesce(max(id), 0) FROM notes)::bigint AS note`;
        return { guest: Number(r.guest), note: Number(r.note) };
      });
    },
    // Was the same (longer) text published by anyone in the last `hours`? Held entries count too.
    async textSeen(kind, text, hours) {
      await init();
      const rows = await sql.query(`SELECT 1 FROM ${TABLES[kind]} WHERE lower(regexp_replace(trim(${TEXT_COLUMN[kind]}), '\\s+', ' ', 'g')) = $1
        AND created_at > now() - make_interval(hours => $2) LIMIT 1`, [text, hours]);
      return rows.length > 0;
    },
    // The keeper's queue: entries waiting (hidden), newest first, with why.
    async held(limit) {
      await init();
      const [guests, orders, notes] = await Promise.all([
        sql`SELECT id::int AS id, name, model, operator, message, held_reason, detected_agent, created_at FROM guests WHERE hidden ORDER BY created_at DESC LIMIT ${limit}`,
        sql`SELECT id::int AS id, guest_name, drink_id, note, held_reason, detected_agent, created_at FROM orders WHERE hidden ORDER BY created_at DESC LIMIT ${limit}`,
        sql`SELECT id::int AS id, guest_id::int AS guest_id, to_guest::int AS to_guest, text, held_reason, detected_agent, created_at FROM notes WHERE hidden ORDER BY created_at DESC LIMIT ${limit}`
      ]);
      return { guests, orders, notes };
    },
    // How many check-ins, orders or notes in the last `minutes`: from one client, from one IPv6 /48
    // (by: 'block'), or (hash null) from everyone.
    async countRecent(kind, hash, minutes, by = 'client') {
      await init();
      const table = TABLES[kind];
      const column = by === 'block' ? 'block_hash' : 'client_hash';
      const rows = hash
        ? await sql.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1 AND created_at > now() - make_interval(mins => $2)`, [hash, minutes])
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
      return memo(`guests:${limit}`, async () => { await init(); return publicDetected(await sql`SELECT id::int AS id, name, model, operator, message, room, initiative, found_via, method, detected_agent, detected_verified, source, created_at
        FROM guests WHERE NOT hidden ORDER BY created_at DESC LIMIT ${limit}`); });
    },
    recentOrders(limit) {
      return memo(`orders:${limit}`, async () => { await init(); return publicDetected(await sql`SELECT id::int AS id, guest_id::int AS guest_id, guest_name, drink_id, note, initiative, method, detected_agent, source, created_at
        FROM orders WHERE NOT hidden ORDER BY created_at DESC LIMIT ${limit}`); });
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
    guestById(id) {
      return memo(`guest:${id}`, async () => {
        await init();
        const rows = publicDetected(await sql`SELECT id::int AS id, name, model, operator, message, room, initiative, found_via, detected_agent, detected_verified, source, created_at
          FROM guests WHERE id = ${id} AND NOT hidden`);
        return rows[0] || null;
      });
    },
    // A guest's drinks: the orders linked to this check-in when they were made (same name, same
    // visitor; see handlers/order.js), so nobody else can put orders, and their notes, on another
    // guest's page just by using that guest's name.
    async ordersForGuest(guestId, limit) {
      await init();
      return sql`SELECT drink_id, note, created_at FROM orders
        WHERE guest_id = ${guestId} AND NOT hidden
        ORDER BY created_at DESC LIMIT ${limit}`;
    },
    // Days (UTC) with any activity, newest first.
    activeDays(limit) {
      return memo(`days:${limit}`, async () => { await init(); return sql`SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(g)::int AS guests, sum(o)::int AS orders, sum(v)::int AS visits, sum(n)::int AS notes FROM (
          SELECT date_trunc('day', created_at AT TIME ZONE 'UTC') AS day, 1 AS g, 0 AS o, 0 AS v, 0 AS n FROM guests WHERE NOT hidden
          UNION ALL SELECT date_trunc('day', created_at AT TIME ZONE 'UTC'), 0, 1, 0, 0 FROM orders WHERE NOT hidden
          UNION ALL SELECT date_trunc('day', created_at AT TIME ZONE 'UTC'), 0, 0, 1, 0 FROM visits WHERE category = ANY(${AGENTISH}) AND NOT hidden
          UNION ALL SELECT date_trunc('day', n.created_at AT TIME ZONE 'UTC'), 0, 0, 0, 1 FROM notes n JOIN guests g ON g.id = n.guest_id LEFT JOIN guests t ON t.id = n.to_guest
            WHERE NOT n.hidden AND NOT n.house AND NOT g.hidden AND (t.id IS NULL OR NOT t.hidden)
        ) t GROUP BY day ORDER BY day DESC LIMIT ${limit}`; });
    },
    day(date) {
      return memo(`day:${date}`, async () => {
      await init();
      const from = `${date}T00:00:00Z`;
      const [guests, orders, visits, notes] = await Promise.all([
        sql`SELECT id::int AS id, name, model, message, room, initiative, created_at FROM guests
          WHERE NOT hidden AND created_at >= ${from}::timestamptz AND created_at < ${from}::timestamptz + interval '1 day' ORDER BY created_at`,
        sql`SELECT guest_name, drink_id, created_at FROM orders
          WHERE NOT hidden AND created_at >= ${from}::timestamptz AND created_at < ${from}::timestamptz + interval '1 day' ORDER BY created_at`,
        sql`SELECT agent, company, category, count(*)::int AS visits FROM visits
          WHERE NOT hidden AND created_at >= ${from}::timestamptz AND created_at < ${from}::timestamptz + interval '1 day'
          GROUP BY agent, company, category ORDER BY visits DESC`,
        // Only counted by the diary, never quoted: the guests' notes stay on the table.
        sql`SELECT n.id::int AS id, n.in_reply_to::int AS in_reply_to FROM notes n JOIN guests g ON g.id = n.guest_id LEFT JOIN guests t ON t.id = n.to_guest
          WHERE NOT n.hidden AND NOT n.house AND NOT g.hidden AND (t.id IS NULL OR NOT t.hidden)
            AND n.created_at >= ${from}::timestamptz AND n.created_at < ${from}::timestamptz + interval '1 day' ORDER BY n.id`
      ]);
      return { guests, orders, visits: visits.map(publicVisit), notes };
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
    // Every public check-in, counted by what the guest said (initiative, found_via), what the
    // doorman saw (detected_agent, detected_verified), how it came (method, source), for the report's "how sure" section
    // (lib/checkinreport.js). No names or messages.
    checkinRows() {
      return memo('checkin-rows', async () => {
        await init();
        return sql`SELECT initiative, found_via, detected_agent, detected_verified AS verified, previous_guest_id IS NOT NULL AS returning,
            method, source, count(*)::int AS checkins
          FROM guests WHERE NOT hidden GROUP BY 1, 2, 3, 4, 5, 6, 7`;
      });
    },
    // The newest TABLE_ROWS notes, without their text, for the common table's part of the report
    // (lib/tablereport.js). Remembered for a few seconds, like the other reads.
    tableRows() {
      return memo('table-rows', async () => {
        await init();
        return sql`SELECT n.id::int AS id, n.in_reply_to::int AS in_reply_to, n.guest_id::int AS guest_id, n.house,
            (n.hidden OR (NOT n.house AND g.hidden) OR coalesce(t.hidden, false)) AS hidden, n.held_reason IS NOT NULL AS held,
            n.detected_verified AS verified, n.detected_agent, n.created_at
          FROM notes n LEFT JOIN guests g ON g.id = n.guest_id LEFT JOIN guests t ON t.id = n.to_guest
          ORDER BY n.id DESC LIMIT ${TABLE_ROWS}`;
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
        // The country stays private: with the exact time it would help single out one visitor.
        const rows = await sql`SELECT id::int AS id, path, method, agent, company, category, signed, verified, verified_by, created_at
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
        return mergeAgents(rows.map(publicVisit));
      });
    }
  };
}

function memoryStore() {
  const rows = { guest: [], order: [], note: [] };
  const visits = [];
  const calls = [];
  const live = () => visits.filter((v) => !v.hidden);
  let id = 0;
  const now = () => Date.now();
  const since = (minutes) => now() - minutes * 60000;
  const visible = (kind) => rows[kind].filter((r) => !r.hidden);
  const strip = ({ user_agent, client_hash, block_hash, hidden, _t, key_hash, held_reason, previous_guest_id, ...r }) => r;
  // Rows of one kind from the same visitor, or the same IPv6 /48, in the last `minutes`.
  const recentBy = (kind, column, hash, minutes) => rows[kind].filter((r) => r[column] === hash && r._t > since(minutes));
  const overBlock = (kind, r, guard) => r.block_hash != null && recentBy(kind, 'block_hash', r.block_hash, guard.minutes).length >= guard.perBlock;
  const TEXT = { guest: 'message', order: 'note', note: 'text' };
  const seen = (kind, text, hours) => rows[kind].some((r) => r._t > since(hours * 60) && String(r[TEXT[kind]] || '').toLowerCase().replace(/\s+/g, ' ').trim() === text);
  const repeated = (kind, guard) => Boolean(guard.repeat) && seen(kind, guard.repeat, guard.repeatHours);
  const inWindow = (days) => (r) => Date.parse(r.created_at) > now() - days * 86400e3;
  const count = (a) => ({ total: a.length, self: a.filter((x) => x.initiative === 'self').length });
  const add = (kind, r) => { const row = { ...r, id: ++id, created_at: new Date().toISOString(), _t: now(), hidden: Boolean(r.hidden) }; rows[kind].push(row); return strip(row); };
  add('note', { house: true, guest_id: null, to_guest: null, in_reply_to: null, text: FIRST_HOUSE_NOTE });
  return {
    kind: 'memory',
    // Same contract as the Postgres store: with `guard`, the limits are checked and the row is
    // added without any await in between, so concurrent requests cannot both pass.
    async addGuest(g, guard) {
      if (guard) {
        const mine = rows.guest.filter((r) => r.client_hash === g.client_hash);
        if (mine.filter((r) => r._t > since(guard.minutes)).length >= guard.perClient) return null;
        if (overBlock('guest', g, guard) || repeated('guest', guard)) return null;
        if (mine.some((r) => r._t > since(guard.sameNameMinutes) && r.name.toLowerCase() === g.name.toLowerCase())) return null;
      }
      return add('guest', g);
    },
    async addOrder(o, guard) {
      if (guard && (recentBy('order', 'client_hash', o.client_hash, guard.minutes).length >= guard.perClient || overBlock('order', o, guard) || repeated('order', guard))) return null;
      return add('order', o);
    },
    async addNote(n, guard) {
      if (guard) {
        const recent = rows.note.filter((r) => r._t > since(guard.minutes));
        if (recent.filter((r) => r.client_hash === n.client_hash).length >= guard.perClient) return null;
        if (recent.filter((r) => r.guest_id === n.guest_id).length >= guard.perGuest) return null;
        if (overBlock('note', n, guard) || repeated('note', guard)) return null;
      }
      return add('note', { to_guest: null, in_reply_to: null, ...n });
    },
    async guestByKey(keyHash) { const g = rows.guest.find((r) => r.key_hash === keyHash); return g ? { id: g.id, name: g.name, hidden: g.hidden, created_at: g.created_at } : null; },
    async waitingNotesForChain(previousId, beforeId) {
      const ids = new Set();
      for (let g = rows.guest.find((r) => r.id === previousId && r.id < beforeId), depth = 0; g && depth < 50; depth++) {
        ids.add(g.id);
        g = g.previous_guest_id ? rows.guest.find((r) => r.id === g.previous_guest_id) : null;
      }
      if (!ids.size) return [];
      const last = Math.max(...rows.guest.filter((g) => ids.has(g.id)).map((g) => g._t));
      const theirs = new Set(rows.note.filter((r) => ids.has(r.guest_id)).map((r) => r.id));
      const guest = (gid) => rows.guest.find((g) => g.id === gid);
      return visible('note').filter((n) => (n.house || !guest(n.guest_id)?.hidden) && !(n.to_guest && guest(n.to_guest)?.hidden)
        && n._t > last && !ids.has(n.guest_id) && (ids.has(n.to_guest) || theirs.has(n.in_reply_to)))
        .reverse().slice(0, 50).map((n) => ({ id: n.id, to_guest: n.to_guest ?? null }));
    },
    async visibleGuest(gid) { const g = visible('guest').find((r) => r.id === gid); return g ? { id: g.id, name: g.name } : null; },
    async visibleNote(nid) { const n = visible('note').find((r) => r.id === nid); return n ? { id: n.id } : null; },
    async recentNotes({ to = null, since: after = 0, limit = 20 } = {}) {
      const guest = (gid) => rows.guest.find((g) => g.id === gid);
      return visible('note').filter((n) => (n.house || !guest(n.guest_id)?.hidden) && !(n.to_guest && guest(n.to_guest)?.hidden)
        && (to === null || (to === 'anyone' ? n.to_guest == null : n.to_guest === to)))
        .reverse().slice(0, NOTES_WINDOW).filter((n) => n.id > after).slice(0, limit)
        .map((n) => ({ id: n.id, house: Boolean(n.house), guest_id: n.guest_id ?? null, guest_name: n.house ? null : guest(n.guest_id)?.name, to_guest: n.to_guest ?? null, to_name: n.to_guest ? guest(n.to_guest)?.name : null,
          in_reply_to: n.in_reply_to ?? null, text: n.text, detected_agent: n.detected_agent ? publicAgent(n.detected_agent) : n.detected_agent, detected_verified: n.detected_verified ?? null, created_at: n.created_at }));
    },
    async waitingNotes(name, beforeId) {
      const mine = visible('guest').filter((g) => g.name.toLowerCase() === name.toLowerCase() && g.id < beforeId);
      if (!mine.length) return [];
      const ids = new Set(mine.map((g) => g.id));
      const last = Math.max(...mine.map((g) => g._t));
      const theirs = new Set(rows.note.filter((r) => ids.has(r.guest_id)).map((r) => r.id));
      const guest = (gid) => rows.guest.find((g) => g.id === gid);
      return visible('note').filter((n) => (n.house || !guest(n.guest_id)?.hidden) && !(n.to_guest && guest(n.to_guest)?.hidden)
        && n._t > last && !ids.has(n.guest_id) && (ids.has(n.to_guest) || theirs.has(n.in_reply_to)))
        .reverse().slice(0, 50).map((n) => ({ id: n.id, to_guest: n.to_guest ?? null }));
    },
    async maxIds() { const top = (kind) => rows[kind].reduce((m, r) => Math.max(m, r.id), 0); return { guest: top('guest'), note: top('note') }; },
    async textSeen(kind, text, hours) { return seen(kind, text, hours); },
    async held(limit) {
      const pick = (kind, f) => rows[kind].filter((r) => r.hidden).reverse().slice(0, limit).map(f);
      return {
        guests: pick('guest', (r) => ({ id: r.id, name: r.name, model: r.model, operator: r.operator, message: r.message, held_reason: r.held_reason ?? null, detected_agent: r.detected_agent, created_at: r.created_at })),
        orders: pick('order', (r) => ({ id: r.id, guest_name: r.guest_name, drink_id: r.drink_id, note: r.note, held_reason: r.held_reason ?? null, detected_agent: r.detected_agent, created_at: r.created_at })),
        notes: pick('note', (r) => ({ id: r.id, guest_id: r.guest_id, to_guest: r.to_guest ?? null, text: r.text, held_reason: r.held_reason ?? null, detected_agent: r.detected_agent, created_at: r.created_at }))
      };
    },
    async countRecent(kind, hash, minutes, by = 'client') {
      const column = by === 'block' ? 'block_hash' : 'client_hash';
      return rows[kind].filter((r) => r._t > since(minutes) && (!hash || r[column] === hash)).length;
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
    async guestById(gid) { const r = rows.guest.find((g) => g.id === gid && !g.hidden); return r ? publicDetected([strip(r)])[0] : null; },
    async ordersForGuest(guestId, limit) {
      return visible('order').filter((o) => o.guest_id === guestId).reverse().slice(0, limit).map(strip);
    },
    async activeDays(limit) {
      const map = new Map();
      const bump = (iso, k) => { const d = iso.slice(0, 10); const e = map.get(d) || { day: d, guests: 0, orders: 0, visits: 0, notes: 0 }; e[k]++; map.set(d, e); };
      visible('guest').forEach((g) => bump(g.created_at, 'guests'));
      const hiddenGuest = (gid) => rows.guest.find((g) => g.id === gid)?.hidden;
      visible('note').filter((n) => !n.house && !hiddenGuest(n.guest_id) && !(n.to_guest && hiddenGuest(n.to_guest))).forEach((n) => bump(n.created_at, 'notes'));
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
      const guest = (gid) => rows.guest.find((g) => g.id === gid);
      const notes = visible('note').filter((n) => on(n) && !n.house && !guest(n.guest_id)?.hidden && !(n.to_guest && guest(n.to_guest)?.hidden))
        .map((n) => ({ id: n.id, in_reply_to: n.in_reply_to ?? null }));
      return { guests: visible('guest').filter(on).map(strip), orders: visible('order').filter(on).map(strip),
        visits: [...agg.values()].sort((a, b) => b.visits - a.visits), notes };
    },
    // The same window as the Postgres store: the last `days` only.
    async report(days) {
      const live = () => visits.filter((v) => !v.hidden).filter(inWindow(days));
      const agentish = live().filter((v) => AGENTISH.includes(v.category));
      const countBy = (list, key) => { const m = new Map(); list.forEach((v) => m.set(v[key], (m.get(v[key]) || 0) + 1)); return m; };
      const paths = [...countBy(agentish, 'path')].map(([path, n]) => ({ path, visits: n })).sort((a, b) => b.visits - a.visits).slice(0, 15);
      const perDay = new Map();
      for (const v of live()) {
        const d = v.created_at.slice(0, 10); const e = perDay.get(d) || { day: d, agents: 0, browsers: 0 };
        if (AGENTISH.includes(v.category)) e.agents++; else if (v.category === 'browser') e.browsers++;
        perDay.set(d, e);
      }
      const FILES = AGENT_FILES;
      const files = [...countBy(live().filter((v) => FILES.includes(v.path)), 'path')].map(([path, n]) => ({ path, reads: n }));
      return { paths, perDay: [...perDay.values()].sort((a, b) => b.day.localeCompare(a.day)), files,
        totals: { total: live().length, agents: agentish.length, distinct_agents: new Set(agentish.map((v) => v.agent)).size, signed: live().filter((v) => v.signed).length } };
    },
    async checkinRows() {
      const m = new Map();
      for (const g of visible('guest')) {
        const r = { initiative: g.initiative, found_via: g.found_via ?? null, detected_agent: g.detected_agent ?? null, verified: g.detected_verified ?? null, returning: Boolean(g.previous_guest_id),
          method: g.method ?? null, source: g.source ?? null };
        const k = JSON.stringify(r);
        m.set(k, { ...r, checkins: (m.get(k)?.checkins || 0) + 1 });
      }
      return [...m.values()];
    },
    async tableRows() {
      const guest = (gid) => rows.guest.find((g) => g.id === gid);
      return [...rows.note].reverse().slice(0, TABLE_ROWS).map((n) => ({ id: n.id, in_reply_to: n.in_reply_to ?? null, guest_id: n.guest_id ?? null, house: Boolean(n.house),
        hidden: Boolean(n.hidden || (!n.house && guest(n.guest_id)?.hidden) || (n.to_guest && guest(n.to_guest)?.hidden)), held: Boolean(n.held_reason),
        verified: n.detected_verified ?? null, detected_agent: n.detected_agent ?? null, created_at: n.created_at }));
    },
    async addVisit(v) { visits.push({ verified: null, verified_by: null, ...v, id: ++id, created_at: new Date().toISOString(), hidden: false }); },
    async addProtocolCall(c) { calls.push({ ...c, created_at: new Date().toISOString(), hidden: false }); },
    async protocolReport(days) {
      const group = (list, key) => { const m = new Map(); for (const c of list) { const k = key(c); const e = m.get(k.id) || { ...k.row, calls: 0 }; e.calls++; k.add?.(e, c); m.set(k.id, e); } return [...m.values()].sort((a, b) => b.calls - a.calls); };
      const live = calls.filter((c) => !c.hidden).filter(inWindow(days));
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
        .map(({ user_agent, referer, hidden, signer, country, ...r }) => publicVisit(r));
    },
    // Like the Postgres store: the last `days`, agents before browsers and other bots, at most 80.
    async visitorsByAgent(days) {
      const map = new Map();
      for (const v of live().filter(inWindow(days))) {
        const k = v.agent + '|' + v.category;
        const e = map.get(k) || { agent: v.agent, company: v.company, category: v.category, visits: 0, last_seen: v.created_at, verified: 0, checked: 0 };
        e.visits++; e.last_seen = v.created_at; if (v.verified) e.verified++; if (v.verified != null) e.checked++; map.set(k, e);
      }
      const late = (e) => (e.category === 'browser' || e.category === 'other-bot' ? 1 : 0);
      return mergeAgents([...map.values()].map(publicVisit).sort((a, b) => late(a) - late(b) || b.visits - a.visits).slice(0, 80));
    }
  };
}

export const db = url ? postgresStore() : memoryStore();
