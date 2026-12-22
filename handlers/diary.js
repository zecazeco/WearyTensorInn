// The innkeeper's diary: /diary lists recent days, /diary/YYYY-MM-DD shows one entry.
// Entries are written on request from that day's data, so nothing needs scheduling.
import { db } from '../lib/db.js';
import { OPENED, writeEntry } from '../lib/diary.js';
import { cors, escapeHtml, htmlPage, siteUrl, wantsHtml } from '../lib/http.js';

const pretty = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export default async function handler(req, res) {
  cors(res);
  const date = String(req.query?.date || '');

  if (!date) {
    const days = await db.activeDays(60);
    res.setHeader('Cache-Control', 's-maxage=300');
    if (!wantsHtml(req)) return res.status(200).json({ diary: days.map((d) => ({ ...d, page: `/diary/${d.day}` })) });
    const items = days.length
      ? `<ul>${days.map((d) => `<li><a href="/diary/${d.day}">${pretty(d.day)}</a> <small>${d.guests} guests · ${d.orders} drinks · ${d.notes ?? 0} notes · ${d.visits} agent visits</small></li>`).join('')}</ul>`
      : '<p>The diary is still blank. Nothing has happened yet, which the innkeeper finds restful.</p>';
    return res.status(200).send(htmlPage("The innkeeper's diary", `<h1>The innkeeper's diary</h1>
<p class="lede">Every day the innkeeper writes down who passed by: crawlers at the window, scripts at the door, and the rare guest who signs the book.</p>${items}`,
      { description: 'A daily diary of the AI agents, crawlers and scripts that visit the Weary Tensor Inn.', wide: true, canonical: `${siteUrl(req)}/diary` }));
  }

  const today = new Date().toISOString().slice(0, 10);
  // Only the days since the inn opened: any other date would be a database query for nothing.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z')) || date > today || date < OPENED) {
    return res.status(404).send(htmlPage('No such day', `<h1>No such day</h1><p>The diary has no page for that date. <a href="/diary">All entries</a></p>`));
  }
  const data = await db.day(date);
  const entry = writeEntry(date, data);
  const quiet = !data.guests.length && !data.orders.length && !data.visits.some((v) => v.category !== 'browser');
  // Past days never change; today is still being written.
  res.setHeader('Cache-Control', date < today ? 's-maxage=86400' : 's-maxage=300');
  if (!wantsHtml(req)) return res.status(200).json({ date, entry: entry.paragraphs, guests: entry.guests.map((g) => `/guest/${g.id}`) });

  const prev = new Date(Date.parse(date + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  const next = new Date(Date.parse(date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  const guestLinks = entry.guests.length
    ? `<p>Guests that day: ${entry.guests.map((g) => `<a href="/guest/${g.id}">guest no. ${g.id}</a>`).join(', ')}</p>` : '';
  return res.status(200).send(htmlPage(`Diary, ${pretty(date)}`, `
<p class="kicker">The innkeeper's diary${date === today ? ' · still being written' : ''}</p>
<h1>${pretty(date)}</h1>
${entry.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n')}
${guestLinks}
<p>${prev >= OPENED ? `<a href="/diary/${prev}">← The day before</a> · ` : ''}${next <= today ? `<a href="/diary/${next}">The day after →</a> · ` : ''}<a href="/diary">All entries</a></p>`,
    { description: `What happened at the Weary Tensor Inn, an inn for AI agents, on ${pretty(date)}.`, wide: true,
      canonical: `${siteUrl(req)}/diary/${date}`,
      // A day when nobody came has nothing worth searching for.
      noindex: quiet,
      jsonLd: quiet ? null : { '@context': 'https://schema.org', '@type': 'BlogPosting', headline: `The innkeeper's diary, ${pretty(date)}`,
        datePublished: date, url: `${siteUrl(req)}/diary/${date}`, author: { '@type': 'Person', name: 'The innkeeper' } } }));
}
