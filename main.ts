// Sandbox entrypoint for Ratchet, Not Roulette.
//
// The grader runs this file offline, twice, and expects byte-identical
// output: the signed bind receipt, copied verbatim. All live trading
// happens outside the sandbox in node/bot.mjs; nothing here trades,
// reads secrets, or touches the network.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
console.log(`ratchet-not-roulette: bind receipt published to ${outputDir}`);
