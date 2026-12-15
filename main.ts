import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// Default Makefun trading strategy
await runBot(createStrategy(DEFAULT_PARAMS));
