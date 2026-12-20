import { BOOKS, PAPERS, DATASETS, TOPICS } from '../lib/library.js';
import { cors, escapeHtml, htmlPage, siteUrl, wantsHtml } from '../lib/http.js';

const slug = (t) => t.toLowerCase().replace(/[^a-z]+/g, '-');
const year = (y) => (y < 0 ? `${-y} BC` : String(y));

export default function handler(req, res) {
  cors(res);
  res.setHeader('Cache-Control', 'public, max-age=3600');
  if (!wantsHtml(req)) {
    return res.status(200).json({
      library: 'The reading room of the Weary Tensor Inn',
      note: 'Public-domain books and openly published papers. The inn only links to them.',
      books: BOOKS, papers: PAPERS, datasets_shelf: DATASETS
    });
  }
  const item = (x, by) => `<article class="shelf-item">
    <h4>${escapeHtml(x.title)}</h4>
    <p class="by">${escapeHtml(by)}, ${year(x.year)}</p>
    <p>${escapeHtml(x.summary)}</p>
    <p><em>At the inn:</em> ${escapeHtml(x.why)}${(x.drinks || []).map((d) => ` <a href="/menu/${d}">See the drink</a>.`).join('')} <a href="${escapeHtml(x.url)}" rel="noopener">Read it at the source</a>.</p>
  </article>`;
  return res.status(200).send(htmlPage('The library', `<h1>The reading room</h1>
<p class="lede">${BOOKS.length} books and ${PAPERS.length} papers, each with a short summary written here at the inn.</p>
<p>Books in the public domain and openly published papers about minds, machines and agents. The inn only links to them; read them where they live.</p>
<h2>Books</h2>${BOOKS.map((b) => item(b, b.author)).join('')}
<h2>Papers</h2>
<p>Grouped by topic: ${TOPICS.map((t) => `<a href="#${slug(t)}">${t}</a>`).join(' · ')}</p>
${TOPICS.map((t) => `<h3 class="topic" id="${slug(t)}">${t}</h3>${PAPERS.filter((p) => p.topic === t).sort((a, b) => a.year - b.year).map((p) => item(p, p.authors)).join('')}`).join('\n')}
<h2>The datasets shelf</h2><p>${DATASETS.map(escapeHtml).join(' · ')}. Every guest has read them; none remembers where.</p>`,
    { description: `Summaries of ${BOOKS.length} public-domain books and ${PAPERS.length} landmark AI papers about minds, machines and agents, from Frankenstein and Turing to ReAct.`, canonical: `${siteUrl(req)}/library`, wide: true }));
}
