import type { Context } from 'grammy';
import { logger } from '../utils/logger.js';

// Together under 10 s: Telegram redelivers an update whose webhook handler takes longer.
export const DB_TIMEOUT_MS = 6000;
export const ANSWER_TIMEOUT_MS = 3000;

export const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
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

/** Never throws: a failed answer is only logged, and the widget times out by itself. */
export async function answerWidget(ctx: Context, body: object): Promise<void> {
  await inTime(ctx.answerWidgetQuery({ data: JSON.stringify(body) }), ANSWER_TIMEOUT_MS).catch((error: unknown) =>
    logger.warn(`Widget query not answered: ${describeError(error)}`)
  );
}
