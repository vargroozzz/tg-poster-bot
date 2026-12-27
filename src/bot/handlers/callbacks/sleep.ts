// src/bot/handlers/callbacks/sleep.ts
import { Context } from 'grammy';
import { bot } from '../../bot.js';
import { logger } from '../../../utils/logger.js';
import { ErrorMessages } from '../../../shared/constants/error-messages.js';
import {
  getSleepWindow,
  isValidSleepWindow,
  saveSleepSettings,
  sleepStatusText,
} from '../../../utils/sleep-window.js';
import { isQueueMapQuery } from '../../queue-map.js';
import { handleSleepDialQuery, replyWithSleepButtons } from '../../sleep-dial.js';
import {
  createSleepStatusKeyboard,
  createHourPickerKeyboard,
  createSleepConfirmKeyboard,
  SLEEP_BUTTONS,
} from '../../keyboards/sleep.keyboard.js';

async function showSleepStatus(ctx: Context): Promise<void> {
  const sleepWindow = await getSleepWindow();
  await ctx.editMessageText(sleepStatusText(sleepWindow), {
    reply_markup: createSleepStatusKeyboard(sleepWindow !== null),
  });
}

export function registerSleep(): void {
  // Everything but the queue map's requests: dials already in the chat send theirs without a prefix.
  bot.on('widget_query', (ctx, next) => (isQueueMapQuery(ctx) ? next() : handleSleepDialQuery(ctx)));

  bot.callbackQuery(SLEEP_BUTTONS, async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});
      await replyWithSleepButtons(ctx, await getSleepWindow());
    } catch (error) {
      logger.error('Error in sleep:buttons callback:', error);
      await ctx.reply('Error loading sleep settings. Please try again.');
    }
  });

  bot.callbackQuery('sleep:enable', async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});
      await ctx.editMessageText('Select start hour:', {
        reply_markup: createHourPickerKeyboard('start'),
      });
    } catch (error) {
      await ErrorMessages.catchAndReply(ctx, error, 'Error showing hour picker. Please try again.', 'sleep:enable callback');
    }
  });

  bot.callbackQuery('sleep:change', async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});
      await ctx.editMessageText('Select start hour:', {
        reply_markup: createHourPickerKeyboard('start'),
      });
    } catch (error) {
      await ErrorMessages.catchAndReply(ctx, error, 'Error showing hour picker. Please try again.', 'sleep:change callback');
    }
  });

  bot.callbackQuery('sleep:disable', async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});
      await saveSleepSettings(null);
      await showSleepStatus(ctx);
    } catch (error) {
      await ErrorMessages.catchAndReply(ctx, error, 'Error disabling sleep hours. Please try again.', 'sleep:disable callback');
    }
  });

  bot.callbackQuery(/^sleep:start:(\d+)$/, async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});
      const startHour = parseInt((ctx.match as RegExpExecArray)[1], 10);
      await ctx.editMessageText('Select end hour:', {
        reply_markup: createHourPickerKeyboard('end', startHour),
      });
    } catch (error) {
      await ErrorMessages.catchAndReply(ctx, error, 'Error showing hour picker. Please try again.', 'sleep:start callback');
    }
  });

  bot.callbackQuery(/^sleep:end:(\d+):(\d+)$/, async (ctx: Context) => {
    try {
      const m = ctx.match as RegExpExecArray;
      const startHour = parseInt(m[1], 10);
      const endHour = parseInt(m[2], 10);

      if (!isValidSleepWindow({ startHour, endHour })) {
        await ctx.answerCallbackQuery({ text: 'End hour must be after start hour', show_alert: true });
        return;
      }

      await ctx.answerCallbackQuery().catch(() => {});
      await ctx.editMessageText(
        `Sleep hours: ${String(startHour).padStart(2, '0')}:00 – ${String(endHour).padStart(2, '0')}:00\n\nConfirm?`,
        { reply_markup: createSleepConfirmKeyboard(startHour, endHour) }
      );
    } catch (error) {
      await ErrorMessages.catchAndReply(ctx, error, 'Error showing confirmation. Please try again.', 'sleep:end callback');
    }
  });

  bot.callbackQuery(/^sleep:confirm:(\d+):(\d+)$/, async (ctx: Context) => {
    try {
      const m = ctx.match as RegExpExecArray;
      const startHour = parseInt(m[1], 10);
      const endHour = parseInt(m[2], 10);

      await ctx.answerCallbackQuery().catch(() => {});
      await saveSleepSettings({ startHour, endHour });
      await showSleepStatus(ctx);
    } catch (error) {
      await ErrorMessages.catchAndReply(ctx, error, 'Error saving sleep settings. Please try again.', 'sleep:confirm callback');
    }
  });

  bot.callbackQuery('sleep:cancel', async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});
      await showSleepStatus(ctx);
    } catch (error) {
      await ErrorMessages.catchAndReply(ctx, error, 'Error cancelling. Please try again.', 'sleep:cancel callback');
    }
  });

}
