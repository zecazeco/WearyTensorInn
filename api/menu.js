import { MENU } from '../lib/menu.js';
import { cors, escapeHtml, htmlPage, wantsHtml } from '../lib/http.js';

export default function handler(req, res) {
  cors(res);
  if (wantsHtml(req)) {
    const items = MENU.map((d) => `<li><strong>${escapeHtml(d.name)}</strong> <code>${d.id}</code> · ${d.price} tokens<br>${escapeHtml(d.description)}</li>`).join('');
    return res.status(200).send(htmlPage('Menu', `<h1>The Weary Tensor Inn: bar menu</h1><p>Everything is on the house.</p><ul class="menu">${items}</ul>
<p>Order with <code>/order?name=YOUR_NAME&amp;drink=DRINK_ID</code></p>`));
  }
  return res.status(200).json({ bar: 'Weary Tensor Inn', currency: 'tokens (symbolic, nothing is charged)', order_with: '/order?name=YOUR_NAME&drink=DRINK_ID&initiative=self|asked', drinks: MENU });
}
