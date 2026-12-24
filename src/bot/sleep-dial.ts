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

// Together under 10 s: Telegram redelivers an update whose webhook handler takes longer.
export const DB_TIMEOUT_MS = 6000;
export const ANSWER_TIMEOUT_MS = 3000;
const EDIT_TIMEOUT_MS = 10_000;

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

async function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Shows the stored window, read here: another query may have saved since. */
async function updateDial(ctx: Context): Promise<void> {
  try {
    const sleepWindow = await inTime(getSleepWindow(), DB_TIMEOUT_MS);
    const edits = await inTime(Promise.allSettled([
      ctx.editMessageWidgetData({ chat_data: JSON.stringify(sleepWindow) }),
      ctx.editMessageCaption({ caption: sleepStatusText(sleepWindow), reply_markup: createSleepDialKeyboard() }),
    ]), EDIT_TIMEOUT_MS);
    edits
      .flatMap((edit) => (edit.status === 'rejected' ? [describeError(edit.reason)] : []))
      .filter((message) => !message.includes('message is not modified'))
      .forEach((message) => logger.warn(`Sleep dial not updated: ${message}`));
  } catch (error) {
    logger.warn(`Sleep dial not updated: ${describeError(error)}`);
  }
}

// One update at a time, so a slow one can't overwrite a newer one.
let dialUpdates = Promise.resolve();

export async function handleSleepDialQuery(ctx: Context): Promise<void> {
  const answer = (body: { window: SleepWindow | null } | { error: string }) =>
    inTime(ctx.answerWidgetQuery({ data: JSON.stringify(body) }), ANSWER_TIMEOUT_MS).catch((error: unknown) =>
      logger.warn(`Sleep dial query not answered: ${describeError(error)}`)
    );

  const data = ctx.widgetQuery?.data ?? '';
  const isRead = data === 'get';
  const requested = isRead ? null : parseSleepDialRequest(data);
  if (requested === undefined) {
    await answer({ error: 'Not saved: the end must be after the start.' });
    return;
  }

  try {
    const sleepWindow = await inTime(isRead ? getSleepWindow() : saveSleepSettings(requested).then(() => requested), DB_TIMEOUT_MS);
    await answer({ window: sleepWindow });
  } catch (error) {
    logger.error(`Sleep dial ${isRead ? 'read' : 'save'} failed: ${describeError(error)}`);
    // A save that timed out may still go through.
    await answer({ error: 'Could not confirm the save. Send /sleep to check.' });
    return;
  }

  // Not awaited: a slow edit would get the query redelivered, and an old save applied again.
  dialUpdates = dialUpdates.then(() => updateDial(ctx));
}
