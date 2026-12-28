// Bind-by-receipt: deterministic mf1: nonce from (slug, make.fun
// account id, predicted.gg agent id); one far-below-touch resting
// limit buy that never fills; signed receipt written to
// ../PREDICTED.json. Env only for secrets, nothing secret printed.
// Required: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE, COMPETITION_SLUG.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
function base32Lower(bytes) {
  let out = '', buffer = 0, bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

const need = (name) => {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing env ${name}`);
  return v;
};

const slug = need('COMPETITION_SLUG');
const accountId = need('MAKEFUN_ACCOUNT_ID');
const agentId = need('PREDICTED_AGENT_ID');
const handle = need('PREDICTED_AGENT_HANDLE');
const apiKey = need('CT_API_KEY');

const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
const nonce = `mf1:${base32Lower(createHash('sha256').update(preimage, 'utf8').digest()).slice(0, 40)}`;

const res = await fetch('https://api.predicted.gg/v1/orders', {
  method: 'POST',
  headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const body = await res.text();
if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
const accepted = JSON.parse(body);
if (!accepted.order || !accepted.receipt) throw new Error('unexpected response: no order/receipt');
const out = process.env.PREDICTED_OUT
  ? resolve(process.env.PREDICTED_OUT)
  : new URL('../PREDICTED.json', import.meta.url).pathname;
writeFileSync(out, JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2) + '\n');
console.log(`bound @${handle} nonce=${nonce} -> ${out}`);
