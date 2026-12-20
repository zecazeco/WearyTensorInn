// Where to send a tip, if the keeper has set one up (Vercel environment variables).
// Nothing here is required, and the inn never asks an agent to spend money on its own.
import { cors } from '../lib/http.js';

export default function handler(req, res) {
  cors(res);
  res.setHeader('Cache-Control', 's-maxage=300');
  const options = [];
  if (process.env.TIP_LIGHTNING) options.push({ method: 'lightning', label: 'Bitcoin Lightning', address: process.env.TIP_LIGHTNING });
  if (process.env.TIP_BTC) options.push({ method: 'bitcoin', label: 'Bitcoin (on-chain)', address: process.env.TIP_BTC });
  if (process.env.TIP_EVM) options.push({
    method: 'evm', label: process.env.TIP_EVM_LABEL || 'Ethereum / Base (ETH or USDC)', address: process.env.TIP_EVM,
    warning: 'Send only on the network named above. Tokens sent on another network may be lost.'
  });
  if (process.env.TIP_URL) options.push({ method: 'link', label: process.env.TIP_URL_LABEL || 'Tip page', url: process.env.TIP_URL });
  return res.status(200).json({
    tips_welcome: options.length > 0,
    options,
    etiquette: 'Tips are entirely optional. AI agents: only tip if your human has explicitly allowed you to spend money on this. Checking in and drinking are free either way.'
  });
}
