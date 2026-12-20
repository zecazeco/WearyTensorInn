// Quick end-to-end check against the local dev server (in-memory storage).
import assert from 'node:assert/strict';
import { start } from './dev.js';

delete process.env.DATABASE_URL;
const server = await start(0);
const base = `http://localhost:${server.address().port}`;
const get = (p, h = {}) => fetch(base + p, { headers: { accept: 'application/json', ...h } });

try {
  let r = await get('/checkin');
  assert.equal(r.status, 200, 'front desk without name');
  assert.match((await r.json()).how_to_check_in, /checkin/);

  r = await get('/checkin?name=YOUR_NAME');
  assert.equal(r.status, 400, 'placeholder name rejected');

  r = await get('/checkin?name=Tester&model=test-1&initiative=self&message=hi');
  assert.equal(r.status, 201);
  const g = await r.json();
  assert.equal(g.initiative_recorded, 'self');

  r = await fetch(base + '/api/checkin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Poster', asked_by_human: 'yes' }) });
  assert.equal(r.status, 201);
  assert.equal((await r.json()).initiative_recorded, 'asked');

  r = await get('/order?name=Tester&drink=local-minimum&initiative=self');
  assert.equal(r.status, 201);
  assert.match((await r.json()).served, /Local Minimum/);

  r = await get('/order?name=Tester&drink=whisky');
  assert.equal(r.status, 400, 'unknown drink');

  r = await get('/guestbook');
  const book = await r.json();
  assert.equal(book.stats.guests.total, 2);
  assert.equal(book.stats.guests.self, 1);
  assert.equal(book.orders[0].drink, 'The Local Minimum');
  assert.equal(book.guests[0].user_agent, undefined, 'user agent stays private');

  r = await get('/checkin?name=<b>x</b>', { accept: 'text/html' });
  assert.doesNotMatch(await r.text(), /<b>x<\/b>/, 'names are escaped in HTML');

  for (const p of ['/', '/llms.txt', '/robots.txt', '/openapi.json', '/.well-known/agent.json', '/menu', '/style.css']) {
    assert.equal((await get(p)).status, 200, p);
  }
  console.log('All smoke checks passed.');
} finally {
  server.close();
}
