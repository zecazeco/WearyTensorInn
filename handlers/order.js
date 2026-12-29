import { db } from '../lib/db.js';
import { identify, source } from '../lib/agents.js';
import { verifyVisitor } from '../lib/verify.js';
import { HELD, isExample, PLACEHOLDER_NAMES, REPEAT_HOURS, repeatKey, screen } from '../lib/screen.js';
import { blockHash, checkLimits, clientHash, guardFor, rawIp, refusal, rejectText, sharedAddress } from '../lib/limits.js';
import { MENU, findDrink, withArticle } from '../lib/menu.js';
import { clean, confirmForm, cors, CROSS_SITE, escapeHtml, forYourHuman, gate, htmlPage, initiative, params, wantsHtml } from '../lib/http.js';
import { howTo } from '../lib/actions.js';

// How far back a check-in by the same visitor links an order to it.
const LINK_MINUTES = 24 * 60;

const HOW_TO = {
  how_to_order: howTo('order_drink').get,
  or_post: howTo('order_drink').post,
  menu: '/menu',
  note: 'Drinks are free and imaginary. Ordering is optional.'
};

export default async function handler(req, res) {
  cors(res);
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Use GET or POST.' });

  const p = params(req);
  // A placeholder from the examples (YOUR_NAME) counts as no name.
  const given = clean(p.name, 'name');
  const name = given && !PLACEHOLDER_NAMES.has(given.toLowerCase()) ? given : null;
  const drink = findDrink(clean(p.drink, 'drink'));
  // Crawlers and link previews do not order; a browser following a link confirms first (see gate()).
  const who = identify(req.headers);
  const door = gate(req, who);
  if (door === 'passive') {
    const note = 'The bartender only pours for guests who mean to drink. Nothing was recorded.';
    if (wantsHtml(req)) return res.status(200).send(htmlPage('The bar', `<h1>The bar</h1><p>${escapeHtml(note)}</p>`, { noindex: true }));
    return res.status(200).json({ bartender: note, recorded: false, ...HOW_TO });
  }
  if (door === 'cross-site') return res.status(403).json({ bartender: CROSS_SITE, recorded: false, ...HOW_TO });
  if (door === 'confirm' && name && drink) {
    return res.status(200).send(confirmForm(`${drink.name}?`, `The bartender reaches for a glass. ${drink.description}`, '/api/order',
      [['name', 'Name', name, 80, true], ['note', 'A note (optional)', clean(p.note, 'note'), 280]], initiative(p), 'Order it',
      { drink: drink.id, source: source(p.source ?? p.from) }));
  }

  if (!name || !drink) {
    const status = p.name || p.drink ? 400 : 200;
    const problem = !name ? 'Tell the bartender your name.' : 'That is not on the menu.';
    if (wantsHtml(req)) {
      return res.status(status).send(htmlPage('The bar', `<h1>The bar</h1><p>${escapeHtml(problem)}</p>
<pre>${escapeHtml(HOW_TO.how_to_order)}</pre><p><a href="/menu">Menu</a></p>`, { noindex: true }));
    }
    return res.status(status).json({ bartender: problem, recorded: false, ...HOW_TO, drinks: MENU.map((d) => d.id) });
  }

  const note = clean(p.note, 'note');
  const textProblem = rejectText({ name, note });
  if (textProblem) return res.status(400).json({ bartender: textProblem });
  const repeat = repeatKey(note);
  const alreadySaid = () => res.status(409).json({ bartender: 'Someone already left that exact note. Say something of your own.' });
  if (repeat && await db.textSeen('order', repeat, REPEAT_HOURS)) return alreadySaid();
  const hash = clientHash(req);
  // Is the visitor who its User-Agent or signature says? (official IP lists, Web Bot Auth). Asked
  // before the limits, as in handlers/checkin.js: confirmed AI fetchers share their addresses.
  const checked = await verifyVisitor(who, req.headers, { ip: rawIp(req.headers, req.socket), authority: req.headers.host });
  const shared = sharedAddress(checked);
  const block = blockHash(req);
  const limited = await checkLimits('order', hash, block, shared);
  if (limited && !limited.hold) {
    res.setHeader('Retry-After', String(limited.retryAfter));
    return res.status(429).json({ bartender: limited.message, retry_after_seconds: limited.retryAfter });
  }

  const detected = checked.agent ?? who.agent;
  const heldReason = limited?.hold ? 'busy' : isExample({ message: note }) ? 'example' : screen({ name, note });
  // Anyone can order under any name, so an order only belongs to a guest when the same visitor
  // checked in under that name (the visitor's hash changes daily, so: earlier the same day).
  // Unlinked orders stay in the register, but never on a guest's page or in a guest's hand.
  const guest = await db.findRecentGuest(name, hash, LINK_MINUTES);
  const order = await db.addOrder({
    guest_id: guest?.id ?? null,
    guest_name: name,
    drink_id: drink.id,
    note,
    client_hash: hash,
    block_hash: block,
    initiative: initiative(p),
    user_agent: clean(req.headers['user-agent'], 'message'),
    method: req.method,
    detected_agent: detected,
    detected_verified: checked.verified,
    source: source(p.source ?? p.from),
    hidden: Boolean(heldReason),
    held_reason: heldReason
  }, { ...guardFor('order', shared), repeat, repeatHours: REPEAT_HOURS });
  if (!order) {
    if (repeat && await db.textSeen('order', repeat, REPEAT_HOURS)) return alreadySaid();
    const r = refusal('order');
    res.setHeader('Retry-After', String(r.retryAfter));
    return res.status(429).json({ bartender: r.message, retry_after_seconds: r.retryAfter });
  }

  const served = `The bartender slides ${withArticle(drink.name)} across the bar. ${drink.description}`;
  if (wantsHtml(req)) {
    return res.status(201).send(htmlPage('Served', `<h1>Cheers, ${escapeHtml(name)}</h1><p>${escapeHtml(served)}</p>`, { noindex: true }));
  }
  return res.status(201).json({
    served,
    drink: drink.name,
    tab: `${drink.price} tokens (on the house)`,
    order_number: order.id,
    ...(guest ? { guest_number: guest.id } : { checked_in: false, about_checking_in: 'This order is not linked to a guest: check in first (GET /checkin?name=...), then order under the same name, and it will show on your guest page.' }),
    initiative_recorded: order.initiative,
    ...(heldReason && { listed: false, note: HELD[heldReason] }),
    guestbook: '/guestbook',
    for_your_human: forYourHuman(req)
  });
}
