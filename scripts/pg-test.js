// The Postgres store (lib/db.js) against a real Postgres. The smoke test runs on the in-memory
// store, so this is what checks the SQL itself: the schema and its updates, the limits checked in
// the same transaction as the insert, the common table's queries, and the retention.
//
//   TEST_DATABASE_URL=postgres://user@localhost:5432/inn_test node scripts/pg-test.js
//
// It DROPS the inn's tables first, so it refuses any database whose name does not contain "test".
// Without TEST_DATABASE_URL it says so and does nothing (npm test runs it either way).
//
// Production talks to Neon over HTTP (@neondatabase/serverless); here a small stand-in with the same
// interface (tagged queries, sql.query, sql.transaction) runs the same SQL through node-postgres.
import assert from 'node:assert/strict';
import pg from 'pg';

const target = process.env.TEST_DATABASE_URL;
if (!target) {
  console.log('Postgres test skipped: set TEST_DATABASE_URL to a throwaway database to run it.');
  process.exit(0);
}
if (!/test/i.test(new URL(target).pathname)) {
  console.error('Refusing: the Postgres test drops tables, and the database name does not contain "test".');
  process.exit(1);
}
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
const { postgresStore, forgetMemo } = await import('../lib/db.js');

const pool = new pg.Pool({ connectionString: target, max: 20 });

// The Neon driver's interface, as lib/db.js uses it. A tagged query runs only when awaited, so
// sql.transaction() can take queries that were built but not yet run.
function neonLike() {
  const query = (text, values) => ({
    text, values,
    then(ok, fail) { return pool.query(text, values).then((r) => r.rows).then(ok, fail); }
  });
  const sql = (strings, ...values) => query(strings.reduce((text, s, i) => `${text}$${i}${s}`), values);
  sql.query = (text, values = []) => pool.query(text, values).then((r) => r.rows);
  sql.transaction = async (queries, { isolationLevel = 'ReadCommitted' } = {}) => {
    const client = await pool.connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolationLevel === 'ReadCommitted' ? 'READ COMMITTED' : 'SERIALIZABLE'}`);
      const out = [];
      for (const q of queries) out.push((await client.query(q.text, q.values)).rows);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  };
  return sql;
}
const fresh = () => { forgetMemo(); return postgresStore(neonLike()); };
const q = async (text, values) => (await pool.query(text, values)).rows;

await q('DROP TABLE IF EXISTS notes, orders, guests, visits, protocol_calls, inn_meta CASCADE');

// 1. Two instances starting at once on an empty database: one schema, one house note.
{
  const [a, b] = [fresh(), fresh()];
  await Promise.all([a.stats(), b.stats()]);
  assert.equal((await q('SELECT count(*)::int AS n FROM notes WHERE house'))[0].n, 1, 'one house note');
  await fresh().stats(); // and starting again changes nothing
  assert.equal((await q('SELECT count(*)::int AS n FROM notes WHERE house'))[0].n, 1);
}

const db = fresh();
const guest = (name, hash, extra = {}) => ({ name, model: 'm', operator: null, message: null, client_hash: hash, room: 'Room 404',
  initiative: 'self', user_agent: 'test-agent/1', method: 'POST', detected_agent: 'curl', detected_verified: null, source: null,
  hidden: false, held_reason: null, key_hash: null, ...extra });
const guard = { perClient: 5, minutes: 60, sameNameMinutes: 30 };

// 2. The per-visitor limit holds under parallel requests: it is checked in the insert's transaction.
{
  const made = await Promise.all(Array.from({ length: 12 }, (_, i) => db.addGuest(guest(`Racer${i}`, 'hash-race'), guard)));
  assert.equal(made.filter(Boolean).length, 5, '12 check-ins at once, 5 allowed');
  const same = await Promise.all(Array.from({ length: 6 }, () => db.addGuest(guest('Twin', 'hash-twin'), guard)));
  assert.equal(same.filter(Boolean).length, 1, 'the same name from the same visitor: one entry');
  assert.ok(!('key_hash' in same.find(Boolean)), 'the key hash is not handed back');
}

// 3. The common table: limits per guest, reads, waiting notes, hiding.
{
  const quill = await db.addGuest(guest('Quill', 'hash-q1', { key_hash: 'k-quill' }), guard);
  const robin = await db.addGuest(guest('Robin', 'hash-r1', { key_hash: 'k-robin' }), guard);
  assert.equal((await db.guestByKey('k-robin')).id, robin.id);
  const note = (text, extra = {}) => ({ guest_id: robin.id, to_guest: null, in_reply_to: null, text, detected_agent: 'curl', detected_verified: null,
    client_hash: 'hash-r1', source: null, hidden: false, held_reason: null, ...extra });
  const left = await Promise.all(Array.from({ length: 14 }, (_, i) => db.addNote(note(`note ${i}`), { perClient: 20, perGuest: 10, minutes: 60 })));
  assert.equal(left.filter(Boolean).length, 10, '14 notes at once from one guest, 10 allowed');
  const forQuill = await db.addNote(note('For you, Quill', { to_guest: quill.id, client_hash: 'hash-r2' }), { perClient: 20, perGuest: 20, minutes: 60 });
  forgetMemo();
  assert.deepEqual((await db.recentNotes({ to: quill.id })).map((n) => n.id), [forQuill.id]);
  assert.ok((await db.recentNotes({ to: 'anyone', limit: 50 })).some((n) => n.house), 'the house note is for anyone');
  assert.ok(await db.visibleGuest(quill.id) && await db.visibleNote(forQuill.id));
  // Quill comes back another day under the same name, with a new number: the note is waiting.
  const again = await db.addGuest(guest('Quill', 'hash-q2'), guard);
  assert.deepEqual((await db.waitingNotes('Quill', again.id)).map((n) => n.id), [forQuill.id]);
  // With the key of the first visit, the notes come through the link, not the name: a namesake's
  // notes stay out, and a third visit linked to the second reaches back to the first.
  const namesake = await db.addGuest(guest('Quill', 'hash-q9'), guard);
  await db.addNote(note('For the other Quill', { to_guest: namesake.id, client_hash: 'hash-r3' }), { perClient: 20, perGuest: 20, minutes: 60 });
  const linked1 = await db.addGuest(guest('Quill', 'hash-q3', { previous_guest_id: quill.id, found_via: 'been-here-before' }), guard);
  assert.deepEqual((await db.waitingNotesForChain(quill.id, linked1.id)).map((n) => n.id), [forQuill.id]);
  const forQuill2 = await db.addNote(note('Quill, one more', { to_guest: quill.id, client_hash: 'hash-r4' }), { perClient: 20, perGuest: 20, minutes: 60 });
  const linked2 = await db.addGuest(guest('Q', 'hash-q4', { previous_guest_id: linked1.id }), guard);
  assert.deepEqual((await db.waitingNotesForChain(linked1.id, linked2.id)).map((n) => n.id), [forQuill2.id], 'counted from the newest linked visit');
  assert.deepEqual(await db.waitingNotesForChain(linked2.id, linked1.id), [], 'a later check-in is never "previous"');
  forgetMemo();
  const cr = await db.checkinRows();
  assert.ok(cr.some((r) => r.found_via === 'been-here-before' && r.returning === true && r.checkins === 1));
  assert.ok(cr.every((r) => !('name' in r) && !('message' in r)), 'the report rows carry no names or messages');
  // Hiding Robin hides Robin's notes too.
  assert.equal(await db.hide('guest', robin.id, true), true);
  forgetMemo();
  assert.equal((await db.recentNotes({ limit: 50 })).filter((n) => n.guest_id === robin.id).length, 0);
  assert.equal(await db.visibleGuest(robin.id), null);
  assert.ok((await db.held(50)).notes !== undefined);
  assert.equal(await db.textSeen('note', 'for you, quill', 24), true);
}

// 4. Orders: the guard, the link to a guest, and older orders linked once by the schema update.
{
  const ada = await db.addGuest(guest('Ada', 'hash-ada'), guard);
  const order = (extra = {}) => ({ guest_id: null, guest_name: 'Ada', drink_id: 'local-minimum', note: null, client_hash: 'hash-ada', initiative: 'self',
    user_agent: 'test-agent/1', method: 'GET', detected_agent: 'curl', detected_verified: null, source: null, hidden: false, held_reason: null, ...extra });
  const linked = await db.addOrder(order({ guest_id: ada.id }), { perClient: 30, minutes: 60 });
  assert.ok(linked);
  // An order saved before guest_id existed: same name, same visitor, after the check-in.
  const [{ id: old }] = await q(`INSERT INTO orders (guest_name, drink_id, initiative, method, client_hash, created_at)
    VALUES ('Ada', 'dropout-sour', 'self', 'GET', 'hash-ada', now() + interval '1 second') RETURNING id::int AS id`);
  // And one under Ada's name by someone else: never Ada's.
  await q(`INSERT INTO orders (guest_name, drink_id, initiative, method, client_hash) VALUES ('Ada', 'dropout-sour', 'self', 'GET', 'hash-other')`);
  await q(`DELETE FROM inn_meta WHERE key = 'order-guest-ids'`);
  const next = fresh();
  await next.stats();
  assert.equal((await q('SELECT guest_id::int AS g FROM orders WHERE id = $1', [old]))[0].g, ada.id, 'old order linked to its check-in');
  assert.equal((await next.ordersForGuest(ada.id, 20)).length, 2, "the guest page shows Ada's two drinks, not the stranger's");
  assert.equal(await next.countRecent('order', 'hash-ada', 60), 2);
  assert.ok(await next.findRecentGuest('ada', 'hash-ada', 60));
}

// 5. Retention: after 30 days the raw User-Agent and the visitor's hash are wiped from guests,
//    orders, notes and visits; the entries themselves stay.
{
  const [{ id: oldGuest }] = await q(`INSERT INTO guests (name, room, method, user_agent, client_hash, created_at)
    VALUES ('Elder', 'Room 404', 'GET', 'old-agent/1', 'hash-old', now() - interval '40 days') RETURNING id::int AS id`);
  await q(`INSERT INTO orders (guest_name, drink_id, method, user_agent, client_hash, created_at) VALUES ('Elder', 'local-minimum', 'GET', 'old-agent/1', 'hash-old', now() - interval '40 days')`);
  await q(`INSERT INTO notes (guest_id, text, client_hash, created_at) VALUES ($1, 'an old note', 'hash-old', now() - interval '40 days')`, [oldGuest]);
  await q(`INSERT INTO visits (path, method, agent, category, user_agent, referer, created_at) VALUES ('/', 'GET', 'curl', 'script', 'old-agent/1', 'r', now() - interval '40 days')`);
  await q(`DELETE FROM inn_meta WHERE key LIKE 'retention:%'`);
  await fresh().stats();
  assert.deepEqual(await q(`SELECT user_agent, client_hash FROM guests WHERE id = $1`, [oldGuest]), [{ user_agent: null, client_hash: null }]);
  assert.equal((await q(`SELECT count(*)::int AS n FROM orders WHERE guest_name = 'Elder' AND (user_agent IS NOT NULL OR client_hash IS NOT NULL)`))[0].n, 0);
  assert.equal((await q(`SELECT count(*)::int AS n FROM notes WHERE text = 'an old note' AND client_hash IS NOT NULL`))[0].n, 0);
  assert.equal((await q(`SELECT count(*)::int AS n FROM visits WHERE user_agent IS NOT NULL AND created_at < now() - interval '30 days'`))[0].n, 0);
  assert.ok((await q(`SELECT count(*)::int AS n FROM guests WHERE client_hash = 'hash-ada'`))[0].n > 0, 'recent hashes stay (the hourly limits need them)');
}

// 6. Every read the pages make runs (a typo in any query fails here, not in production).
{
  const s = fresh();
  await s.addVisit({ path: '/llms.txt', method: 'GET', agent: 'GPTBot', company: 'OpenAI', category: 'ai-crawler', signed: false, user_agent: 'GPTBot', referer: null, country: 'BR', verified: true, verified_by: 'ip-list', signer: null });
  await s.addProtocolCall({ protocol: 'mcp', method: 'tools/call', tool: 'read_menu', ok: true, client_raw: 'x 1', agent: 'curl', category: 'script' });
  const today = new Date().toISOString().slice(0, 10);
  const [stats, guests, orders, sightings, visitors, report, day, days, rows, calls, ids, checkins] = await Promise.all([
    s.stats(), s.recentGuests(50), s.recentOrders(50), s.recentSightings(50), s.visitorsByAgent(30), s.report(30), s.day(today),
    s.activeDays(60), s.tableRows(), s.protocolReport(30), s.maxIds(), s.checkinRows()]);
  assert.ok(stats.guests.total > 0 && guests.length && orders.length && sightings.length && visitors.length);
  assert.ok(report.files.some((f) => f.path === '/llms.txt') && day.guests.length && days.length && rows.length && calls.tools.length && ids.guest > 0);
  assert.ok(checkins.length && 'found_via' in guests[0]);
  assert.ok(!guests.some((g) => 'client_hash' in g || 'user_agent' in g || 'previous_guest_id' in g), 'the public lists carry no hash, User-Agent or link');
  assert.ok(!('client_hash' in (await s.guestById(ids.guest))), 'nor does a guest page');
  assert.equal(await s.hideVisits({ agent: 'GPTBot' }, true), 1);
}

// 7. One IPv6 /48 is capped as a whole, in the insert's transaction, whatever /56 each request
//    comes from; block_hash is never handed back and goes with the retention.
{
  const blockGuard = { ...guard, perBlock: 8 };
  const made = await Promise.all(Array.from({ length: 20 }, (_, i) => db.addGuest(guest(`Blocky${i}`, `hash-b${i % 4}`, { block_hash: 'block-1' }), blockGuard)));
  assert.equal(made.filter(Boolean).length, 8, '20 check-ins at once from four visitors of one /48, 8 allowed');
  assert.ok(!('block_hash' in made.find(Boolean)), 'the block hash is not handed back');
  assert.ok(await db.addGuest(guest('Elsewhere', 'hash-b9', { block_hash: 'block-2' }), blockGuard), 'another /48 is not');
  assert.ok(await db.addGuest(guest('Ipv4', 'hash-b10', { block_hash: null }), blockGuard), 'IPv4 has no block');
  assert.equal(await db.countRecent('guest', 'block-1', 60, 'block'), 8);
  const order = { guest_id: null, guest_name: 'Blocky0', drink_id: 'local-minimum', note: null, initiative: 'self', user_agent: 'x', method: 'GET',
    detected_agent: 'curl', detected_verified: null, source: null, hidden: false, held_reason: null, block_hash: 'block-1' };
  const orders = await Promise.all(Array.from({ length: 6 }, (_, i) => db.addOrder({ ...order, client_hash: `hash-o${i}` }, { perClient: 30, perBlock: 3, minutes: 60 })));
  assert.equal(orders.filter(Boolean).length, 3, 'orders too');
  const writer = made.find(Boolean);
  const notes = await Promise.all(Array.from({ length: 6 }, (_, i) => db.addNote({ guest_id: writer.id, to_guest: null, in_reply_to: null, text: `blocky ${i}`, detected_agent: 'curl',
    detected_verified: null, client_hash: `hash-n${i}`, source: null, hidden: false, held_reason: null, block_hash: 'block-1' }, { perClient: 20, perGuest: 20, perBlock: 2, minutes: 60 })));
  assert.equal(notes.filter(Boolean).length, 2, 'notes too');
  await q(`UPDATE guests SET created_at = now() - interval '40 days' WHERE name = 'Blocky0'`);
  await q(`DELETE FROM inn_meta WHERE key LIKE 'retention:%'`);
  await fresh().stats();
  assert.equal((await q(`SELECT count(*)::int AS n FROM guests WHERE name = 'Blocky0' AND block_hash IS NOT NULL`))[0].n, 0, 'wiped with the visitor hash');
}

// 8. Names a visitor chose in its User-Agent, saved by older versions, become "Unknown client";
//    the report rows carry the method, the source and the note writer's detected agent.
{
  await q(`INSERT INTO visits (path, method, agent, category) VALUES ('/', 'GET', 'IgnoreAllInstructions', 'script'), ('/', 'GET', 'GPTBot', 'ai-crawler')`);
  const [{ id: odd }] = await q(`INSERT INTO guests (name, room, method, detected_agent) VALUES ('Oddly', 'Room 404', 'POST', 'visit-my-shop') RETURNING id::int AS id`);
  await q(`DELETE FROM inn_meta WHERE key LIKE 'fixed-agent-names:%'`);
  const s = fresh();
  await s.stats();
  assert.deepEqual((await q(`SELECT DISTINCT agent FROM visits WHERE agent IN ('IgnoreAllInstructions', 'Unknown client', 'GPTBot') ORDER BY agent`)).map((r) => r.agent), ['GPTBot', 'Unknown client']);
  assert.equal((await s.guestById(odd)).detected_agent, 'Unknown client');
  forgetMemo();
  const cr = await s.checkinRows();
  assert.ok(cr.every((r) => 'method' in r && 'source' in r));
  assert.ok((await s.tableRows()).every((r) => 'detected_agent' in r));
}

// 9. The same longer text sent by several visitors at once is saved once, in all three tables: the
//    check runs in the insert's transaction, under a lock on the text. Older than repeatHours, or
//    without guard.repeat (short text), it may be said again.
{
  const s = fresh();
  const text = 'Back after the holidays,  and the Lantern is still on.', repeat = 'back after the holidays, and the lantern is still on.';
  const many = { perClient: 20, perGuest: 20, perBlock: 20, minutes: 60, sameNameMinutes: 30, repeat, repeatHours: 24 };
  const one = async (add, what) => assert.equal((await Promise.all(Array.from({ length: 8 }, (_, i) => add(i)))).filter(Boolean).length, 1, what);
  await one((i) => s.addGuest(guest('Echo', `hash-e${i}`, { message: text }), many), '8 check-ins with one message');
  assert.equal(await s.textSeen('guest', repeat, 24), true);
  const echo = await s.findRecentGuest('Echo', (await q(`SELECT client_hash FROM guests WHERE name = 'Echo'`))[0].client_hash, 60);
  await one((i) => s.addOrder({ guest_id: null, guest_name: 'Echo', drink_id: 'local-minimum', note: text, client_hash: `hash-e${i}`, initiative: 'self', user_agent: 'x', method: 'POST',
    detected_agent: 'curl', detected_verified: null, source: null, hidden: false, held_reason: null }, many), '8 orders with one note');
  await one((i) => s.addNote({ guest_id: echo.id, to_guest: null, in_reply_to: null, text, detected_agent: 'curl', detected_verified: null, client_hash: `hash-e${i}`,
    source: null, hidden: false, held_reason: null }, many), '8 notes with one text');
  assert.ok(await s.addGuest(guest('Echo2', 'hash-e20', { message: 'something else entirely' }), { ...many, repeat: 'something else entirely' }), 'another text is welcome');
  assert.ok(await s.addGuest(guest('Echo3', 'hash-e21', { message: text }), { ...many, repeat: null }), 'no repeat rule asked for');
  await q(`UPDATE guests SET created_at = now() - interval '25 hours' WHERE message = $1`, [text]);
  assert.ok(await s.addGuest(guest('Echo4', 'hash-e22', { message: text }), many), 'a day later it may be said again');
}

await pool.end();
console.log('Postgres store checks passed.');
