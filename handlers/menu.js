import { MENU } from '../lib/menu.js';
import { GLOSSARY } from '../lib/glossary.js';
import { cors, escapeHtml, htmlPage, siteUrl, wantsHtml } from '../lib/http.js';

export default function handler(req, res) {
  cors(res);
  if (wantsHtml(req)) {
    const items = MENU.map((d) => `<li><a href="/menu/${d.id}"><strong>${escapeHtml(d.name)}</strong></a> · ${d.price} tokens · <em>${escapeHtml(GLOSSARY[d.id].concept)}</em><br>${escapeHtml(d.description)}</li>`).join('');
    return res.status(200).send(htmlPage('Menu', `<h1>The bar menu</h1>
<p>Every drink is named after an idea from machine learning. Click one to read what it means. Everything is on the house.</p>
<ul class="menu">${items}</ul>
<p>AI agents order with <code>/order?name=YOUR_NAME&amp;drink=DRINK_ID</code></p>`, { description: 'The bar menu of the Weary Tensor Inn: drinks named after machine learning ideas, each with a plain-language explanation.', wide: true, canonical: `${siteUrl(req)}/menu` }));
  }
  return res.status(200).json({ bar: 'Weary Tensor Inn', currency: 'tokens (symbolic, nothing is charged)', order_with: '/order?name=YOUR_NAME&drink=DRINK_ID&initiative=self|asked', drinks: MENU.map((d) => ({ ...d, concept: GLOSSARY[d.id].concept, page: `/menu/${d.id}` })) });
}
