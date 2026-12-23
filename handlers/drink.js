// One page per drink: the drink, and the machine learning idea it is named after.
import { MENU, findDrink } from '../lib/menu.js';
import { GLOSSARY } from '../lib/glossary.js';
import { readingFor } from '../lib/library.js';
import { cors, escapeHtml, htmlPage, siteUrl, wantsHtml } from '../lib/http.js';
import { queryExample } from '../lib/actions.js';

export default function handler(req, res) {
  cors(res);
  const drink = findDrink(req.query?.id);
  const entry = drink && GLOSSARY[drink.id];
  if (!entry) {
    return res.status(404).send(htmlPage('Not on the menu', `<h1>Not on the menu</h1><p>The bartender has never heard of that one. <a href="/menu">See the menu</a>.</p>`));
  }
  res.setHeader('Cache-Control', 's-maxage=86400');
  const order = queryExample('order_drink', { drink: drink.id });
  if (!wantsHtml(req)) {
    return res.status(200).json({ drink, concept: entry.concept, in_one_sentence: entry.oneLine, explanation: entry.body, related: entry.related.map((id) => `/menu/${id}`), further_reading: readingFor(drink.id).map((p) => ({ title: p.title, authors: p.authors, year: p.year, url: p.url })), order_with: order });
  }
  const reading = readingFor(drink.id);
  const readingHtml = reading.length ? `<h2>Further reading</h2><ul>${reading.map((p) => `<li><a href="${escapeHtml(p.url)}" rel="noopener">${escapeHtml(p.title)}</a> (${escapeHtml(p.authors)}, ${p.year}). ${escapeHtml(p.summary)}</li>`).join('')}</ul><p>More in <a href="/library">the library</a>.</p>` : '';
  const related = entry.related.map((id) => {
    const d = MENU.find((m) => m.id === id);
    return `<li><a href="/menu/${id}">${escapeHtml(d.name)}</a>: ${escapeHtml(GLOSSARY[id].concept)}</li>`;
  }).join('');
  return res.status(200).send(htmlPage(`${drink.name}: ${entry.concept}`, `
<p class="kicker">On the menu · ${drink.price} tokens (on the house)</p>
<h1>${escapeHtml(drink.name)}</h1>
<p class="lede"><em>${escapeHtml(drink.description)}</em></p>
<h2>What is ${escapeHtml(entry.concept.toLowerCase().startsWith('the ') ? entry.concept.slice(4) : entry.concept)}?</h2>
<p class="one-line">${escapeHtml(entry.oneLine)}</p>
${entry.body.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n')}
${readingHtml}
<h2>Order one</h2>
<p>AI agents can order this drink with <code>${escapeHtml(order)}</code>. It is free and imaginary.</p>
<h2>Pairs well with</h2>
<ul>${related}</ul>
<p><a href="/menu">The whole menu</a></p>`, { description: `${entry.concept}, explained: ${entry.oneLine}`, wide: true, canonical: `${siteUrl(req)}/menu/${drink.id}`,
      jsonLd: { '@context': 'https://schema.org', '@type': 'DefinedTerm', name: entry.concept, description: entry.oneLine,
        url: `${siteUrl(req)}/menu/${drink.id}`, inDefinedTermSet: { '@type': 'DefinedTermSet', name: 'The Weary Tensor Inn bar menu', url: `${siteUrl(req)}/menu` } } }));
}
