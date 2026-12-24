import type { Context } from 'grammy';
import { logger } from '../utils/logger.js';
import {
  getSleepWindow,
  isValidSleepWindow,
  saveSleepSettings,
  sleepStatusText,
  type SleepWindow,
} from '../utils/sleep-window.js';
import { createSleepDialKeyboard, createSleepStatusKeyboard } from './keyboards/sleep.keyboard.js';
import { SLEEP_DIAL_HTML } from './sleep-dial.page.js';

// Telegram drops an answer after 15 s, and redelivers an update whose webhook handler takes over 10 s.
export const SAVE_TIMEOUT_MS = 6000;

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function replyWithSleepButtons(ctx: Context, sleepWindow: SleepWindow | null): Promise<void> {
  await ctx.reply(sleepStatusText(sleepWindow), { reply_markup: createSleepStatusKeyboard(sleepWindow !== null) });
}

/** The dial, or the button message when Telegram refuses the widget (a group chat, for one). */
export async function replyWithSleepSettings(ctx: Context): Promise<void> {
  const sleepWindow = await getSleepWindow();
  try {
    await ctx.replyWithWidget(SLEEP_DIAL_HTML, {
      chat_data: JSON.stringify(sleepWindow),
      caption: sleepStatusText(sleepWindow),
      allow_queries: true,
      reply_markup: createSleepDialKeyboard(),
    });
  } catch (error) {
    logger.warn(`Sleep dial not sent, using buttons: ${describeError(error)}`);
    await replyWithSleepButtons(ctx, sleepWindow);
  }
}

/** The window to save, null to turn sleep off, undefined when the request is not a valid one. */
export function parseSleepDialRequest(data: string): SleepWindow | null | undefined {
  if (data === 'off') return null;
  const match = /^save:(\d{1,2}):(\d{1,2})$/.exec(data);
  if (!match) return undefined;
  const sleepWindow = { startHour: Number(match[1]), endHour: Number(match[2]) };
  return isValidSleepWindow(sleepWindow) ? sleepWindow : undefined;
}

async function saveInTime(sleepWindow: SleepWindow | null): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      saveSleepSettings(sleepWindow),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), SAVE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function handleSleepDialQuery(ctx: Context): Promise<void> {
  const answer = (body: { window: SleepWindow | null } | { error: string }) =>
    ctx
      .answerWidgetQuery({ data: JSON.stringify(body) })
      .catch((error: unknown) => logger.warn(`Sleep dial query not answered: ${describeError(error)}`));

  const sleepWindow = parseSleepDialRequest(ctx.widgetQuery?.data ?? '');
  if (sleepWindow === undefined) {
    await answer({ error: 'Not saved: the end must be after the start.' });
    return;
  }

  try {
    await saveInTime(sleepWindow);
  } catch (error) {
    logger.error(`Sleep dial save failed: ${describeError(error)}`);
    // A save that timed out may still go through.
    await answer({ error: 'Could not confirm the save. Send /sleep to check.' });
    return;
  }

  await answer({ window: sleepWindow });
  const edits = await Promise.allSettled([
    ctx.editMessageWidgetData({ chat_data: JSON.stringify(sleepWindow) }),
    ctx.editMessageCaption({ caption: sleepStatusText(sleepWindow), reply_markup: createSleepDialKeyboard() }),
  ]);
  edits
    .flatMap((edit) => (edit.status === 'rejected' ? [describeError(edit.reason)] : []))
    .filter((message) => !message.includes('message is not modified'))
    .forEach((message) => logger.warn(`Sleep dial saved but not updated: ${message}`));
}
