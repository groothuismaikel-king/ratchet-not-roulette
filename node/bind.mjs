// Bind-by-receipt helper.
//
// The competition links a predicted.gg agent to this entry without
// OAuth: derive a deterministic nonce from the competition slug, the
// make.fun account id and the agent id, place one resting limit buy
// far below the market carrying that nonce (it never fills), and
// store the signed receipt as ../PREDICTED.json for the sandbox
// entrypoint to publish.
//
// Required environment (secrets stay in env, never printed):
//   CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
//   PREDICTED_AGENT_HANDLE, COMPETITION_SLUG

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function encodeBase32Lower(bytes) {
  let output = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) output += BASE32[(buffer << (5 - bits)) & 31];
  return output;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

const slug = required('COMPETITION_SLUG');
const accountId = required('MAKEFUN_ACCOUNT_ID');
const agentId = required('PREDICTED_AGENT_ID');
const handle = required('PREDICTED_AGENT_HANDLE');
const apiKey = required('CT_API_KEY');

const preimage = ['makefun predicted bind v1', slug, accountId, agentId].join('\n');
const digest = createHash('sha256').update(preimage, 'utf8').digest();
const nonce = `mf1:${encodeBase32Lower(digest).slice(0, 40)}`;

const response = await fetch('https://api.predicted.gg/v1/orders', {
  method: 'POST',
  headers: {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  },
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
const text = await response.text();
if (!response.ok) {
  throw new Error(`bind order HTTP ${response.status}: ${text.slice(0, 300)}`);
}
const accepted = JSON.parse(text);
if (!accepted.order || !accepted.receipt) {
  throw new Error('bind response carried no order/receipt pair');
}

const destination = process.env.PREDICTED_OUT
  ? resolve(process.env.PREDICTED_OUT)
  : new URL('../PREDICTED.json', import.meta.url).pathname;
const document = { handle, order: accepted.order, receipt: accepted.receipt };
writeFileSync(destination, JSON.stringify(document, null, 2) + '\n');
console.log(`bound @${handle} nonce=${nonce} -> ${destination}`);
