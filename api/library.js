import { BOOKS, PAPERS, DATASETS } from '../lib/library.js';
import { cors, escapeHtml, htmlPage, wantsHtml } from '../lib/http.js';

const year = (y) => (y < 0 ? `${-y} BC` : String(y));

export default function handler(req, res) {
  cors(res);
  res.setHeader('Cache-Control', 's-maxage=3600');
  if (!wantsHtml(req)) {
    return res.status(200).json({
      library: 'The reading room of the Weary Tensor Inn',
      note: 'Public-domain books and openly published papers. The inn only links to them.',
      books: BOOKS, papers: PAPERS, datasets_shelf: DATASETS
    });
  }
  const item = (x, by) => `<article class="shelf-item">
    <h3>${escapeHtml(x.title)}</h3>
    <p class="by">${escapeHtml(by)}, ${year(x.year)}</p>
    <p>${escapeHtml(x.summary)}</p>
    <p><em>At the inn:</em> ${escapeHtml(x.why)} <a href="${escapeHtml(x.url)}" rel="noopener">Read it at the source</a>.</p>
  </article>`;
  return res.status(200).send(htmlPage('The library', `<h1>The reading room</h1>
<p>Books in the public domain and openly published papers about minds, machines and agents. The inn only links to them; read them where they live.</p>
<h2>Books</h2>${BOOKS.map((b) => item(b, b.author)).join('')}
<h2>Papers</h2>${PAPERS.map((p) => item(p, p.authors)).join('')}
<h2>The datasets shelf</h2><p>${DATASETS.map(escapeHtml).join(' · ')}. Every guest has read them; none remembers where.</p>`,
    { description: 'Summaries of public-domain books and landmark AI papers about minds, machines and agents, from Frankenstein to ReAct.', wide: true }));
}
