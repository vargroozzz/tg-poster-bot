import { Agent } from 'node:https';
import { Bot } from 'grammy';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { createAuthGate } from './auth-gate.js';
import { retryOnNetworkError } from './retry-on-network-error.js';

// grammy's default keep-alive agent holds idle sockets forever; Telegram closes them in the
// quiet stretch between slots, and the next send fails instantly on the dead socket. Drop
// idle sockets after 5s, as Node's own global agent does.
export const bot = new Bot(config.botToken, {
  client: { baseFetchConfig: { agent: new Agent({ keepAlive: true, timeout: 5_000 }) } },
});

// A dropped delete otherwise leaves a stray preview message in the chat.
bot.api.config.use(retryOnNetworkError);

bot.use(createAuthGate(config.authorizedUserId));

// Logging middleware
bot.use(async (ctx, next) => {
  const updateType = ctx.update.message
    ? 'message'
    : ctx.update.callback_query
    ? 'callback_query'
    : 'other';
  logger.debug(`Received update: ${updateType}`, {
    updateId: ctx.update.update_id,
    from: ctx.from?.id,
  });

  await next();
});

// Error handler
bot.catch((err) => {
  logger.error('Bot error:', err.error);
});

export async function initBot(): Promise<void> {
  try {
    // Initialize bot to fetch bot info
    await bot.init();
    logger.info(`Bot initialized: @${bot.botInfo.username}`);
  } catch (error) {
    logger.error('Failed to initialize bot:', error);
    throw error;
  }
}
