import { createHmac } from 'node:crypto';
import { webhookCallback, type Bot } from 'grammy';

/** Derived from the bot token, so it needs no setting of its own. */
export const webhookSecret = (botToken: string): string =>
  createHmac('sha256', botToken).update('telegram-webhook').digest('hex');

export const createWebhookHandler = (bot: Bot) =>
  webhookCallback(bot, 'http', { secretToken: webhookSecret(bot.token) });
