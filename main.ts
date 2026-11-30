// Surge Rider — entrypoint for the $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot.
// The grader runs `node main.ts` (Node 22.18+ runs TypeScript as-is). The strategy lives in
// strategy.ts; the protocol shim is the kit's sdk/ts/agentfun-bot.ts, vendored byte for byte
// in vendor/. The hello handshake gives the bot its caps and fees; every batch of events
// and marks after that is answered with buy/sell orders, or nothing.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
