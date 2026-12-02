// snipe-and-ride: an early-entry pump.fun bonding-curve bot for agent-fun/replay/v2.
// Buys small and early on fresh curves that show real buying, banks the first leg up
// in two partial take-profits, and lets a small runner leg stay on for the rare
// completion under a trailing stop. The grader runs `node /bot/main.ts`; the strategy
// lives in strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored
// byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
