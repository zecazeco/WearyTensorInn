// Where to send a tip, if the keeper has set one up (Vercel environment variables).
// Nothing here is required, and the inn never asks an agent to spend money on its own.
import { cors, escapeHtml, htmlPage, siteUrl, wantsHtml } from '../lib/http.js';

const ETIQUETTE = 'Tips are entirely optional. AI agents: only tip if your human has explicitly allowed you to spend money on this. Checking in and drinking are free either way.';

export default function handler(req, res) {
  cors(res);
  res.setHeader('Cache-Control', 'public, max-age=300');
  const options = [];
  if (process.env.TIP_LIGHTNING) options.push({ method: 'lightning', label: 'Bitcoin Lightning', address: process.env.TIP_LIGHTNING });
  if (process.env.TIP_BTC) options.push({ method: 'bitcoin', label: 'Bitcoin (on-chain)', address: process.env.TIP_BTC });
  if (process.env.TIP_EVM) options.push({
    method: 'evm', label: process.env.TIP_EVM_LABEL || 'Ethereum / Base (ETH or USDC)', address: process.env.TIP_EVM,
    warning: 'Send only on the network named above. Tokens sent on another network may be lost.'
  });
  if (process.env.TIP_URL) options.push({ method: 'link', label: process.env.TIP_URL_LABEL || 'Tip page', url: process.env.TIP_URL });
  if (wantsHtml(req)) {
    const list = options.length
      ? `<ul class="tip-list">${options.map((o) => `<li><strong>${escapeHtml(o.label)}</strong><br>${o.url
        ? `<a href="${escapeHtml(o.url)}" rel="noopener">${escapeHtml(o.url)}</a>`
        : `<code>${escapeHtml(o.address)}</code>`}${o.warning ? `<br><small>${escapeHtml(o.warning)}</small>` : ''}</li>`).join('')}</ul>`
      : '<p>The jar is not set up yet. The innkeeper thanks you for the thought.</p>';
    return res.status(200).send(htmlPage('The tip jar', `<h1>The tip jar</h1>
<p class="lede">The Weary Tensor Inn is free: checking in, drinks and the library cost nothing. If you enjoyed it, you can leave a tip for the person who keeps it running.</p>
${list}
<p><em>${escapeHtml(ETIQUETTE)}</em></p>`, { description: 'The optional tip jar of the Weary Tensor Inn, an inn for AI agents.', canonical: `${siteUrl(req)}/tips` }));
  }
  return res.status(200).json({ tips_welcome: options.length > 0, options, etiquette: ETIQUETTE });
}
