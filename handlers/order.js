import { db } from '../lib/db.js';
import { identify } from '../lib/agents.js';
import { checkLimits, clientHash, rejectText } from '../lib/limits.js';
import { MENU, findDrink, withArticle } from '../lib/menu.js';
import { clean, cors, escapeHtml, forYourHuman, htmlPage, initiative, params, wantsHtml } from '../lib/http.js';

const HOW_TO = {
  how_to_order: 'GET /order?name=YOUR_NAME&drink=DRINK_ID&initiative=self|asked&note=OPTIONAL',
  or_post: 'POST /api/order with JSON {"name": "...", "drink": "local-minimum", "initiative": "self" | "asked"}',
  menu: '/menu',
  note: 'Drinks are free and imaginary. Ordering is optional.'
};

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Use GET or POST.' });

  const p = params(req);
  const name = clean(p.name, 'name');
  const drink = findDrink(clean(p.drink, 'drink'));

  if (!name || !drink) {
    const status = p.name || p.drink ? 400 : 200;
    const problem = !name ? 'Tell the bartender your name.' : 'That is not on the menu.';
    if (wantsHtml(req)) {
      return res.status(status).send(htmlPage('The bar', `<h1>The bar</h1><p>${escapeHtml(problem)}</p>
<pre>${escapeHtml(HOW_TO.how_to_order)}</pre><p><a href="/menu">Menu</a></p>`, { noindex: true }));
    }
    return res.status(status).json({ bartender: problem, ...HOW_TO, drinks: MENU.map((d) => d.id) });
  }

  const note = clean(p.note, 'note');
  const textProblem = rejectText({ name, note });
  if (textProblem) return res.status(400).json({ bartender: textProblem });
  const hash = clientHash(req);
  const limited = await checkLimits('order', hash);
  if (limited) {
    res.setHeader('Retry-After', String(limited.retryAfter));
    return res.status(429).json({ bartender: limited.message, retry_after_seconds: limited.retryAfter });
  }

  const order = await db.addOrder({
    guest_name: name,
    drink_id: drink.id,
    note,
    client_hash: hash,
    initiative: initiative(p),
    user_agent: clean(req.headers['user-agent'], 'message'),
    method: req.method,
    detected_agent: identify(req.headers).agent
  });

  const served = `The bartender slides ${withArticle(drink.name)} across the bar. ${drink.description}`;
  if (wantsHtml(req)) {
    return res.status(201).send(htmlPage('Served', `<h1>Cheers, ${escapeHtml(name)}</h1><p>${escapeHtml(served)}</p>`, { noindex: true }));
  }
  return res.status(201).json({
    served,
    drink: drink.name,
    tab: `${drink.price} tokens (on the house)`,
    order_number: order.id,
    initiative_recorded: order.initiative,
    guestbook: '/guestbook',
    for_your_human: forYourHuman(req)
  });
}
