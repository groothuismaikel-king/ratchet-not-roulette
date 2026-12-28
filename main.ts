// Ratchet, Not Roulette sandbox entry: publish the bind receipt
// unchanged. Trading happens in node/bot.mjs outside this sandbox.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const sourceRoot = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const targetRoot = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(targetRoot, { recursive: true });
copyFileSync(join(sourceRoot, 'PREDICTED.json'), join(targetRoot, 'PREDICTED.json'));
console.log('ratchet-not-roulette receipt published to', targetRoot);
