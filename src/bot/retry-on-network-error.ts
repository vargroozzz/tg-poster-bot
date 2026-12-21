import { HttpError, type Transformer } from 'grammy';
import { logger } from '../utils/logger.js';

// Deletes: a delete that already went through just fails as "not found" the second time.
const RETRIED_METHODS = new Set(['deleteMessage', 'deleteMessages']);
// A send retried after a dropped response could post twice, so only sends to a private chat
// (the bot's prompts to the owner, chat ids > 0) are retried: a doubled prompt is harmless there,
// a lost one answered a sent post with an error. Channel posts (ids < 0) never are.
const isPrivateSend = (method: string, payload: object): boolean =>
  method === 'sendMessage' && 'chat_id' in payload && typeof payload.chat_id === 'number' && payload.chat_id > 0;
export const RETRY_DELAY_MS = 1000;
// Only a fast failure (reset, DNS) is retried: a stalled request already ate the time a webhook
// update has (10s), and retrying it would push the handler past it into Telegram's redelivery.
export const FAST_FAILURE_MS = 3000;
const ALREADY_DELETED = /message to delete not found/i;

/** Retries a delete or a private send once, after a short pause, when the request fails fast on the network. */
export const retryOnNetworkError: Transformer = async (prev, method, payload, signal) => {
  const started = Date.now();
  try {
    return await prev(method, payload, signal);
  } catch (error) {
    const retriable =
      error instanceof HttpError &&
      (RETRIED_METHODS.has(method) || isPrivateSend(method, payload)) &&
      Date.now() - started < FAST_FAILURE_MS &&
      !signal?.aborted;
    if (!retriable) throw error;
    logger.warn(`${method} failed on the network, retrying once: ${error.message}`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    const retried = await prev(method, payload, signal);
    // The first request went through and only its response was lost: the caller's "failed to
    // delete" warning that follows is about a message that is already gone.
    if (!retried.ok && ALREADY_DELETED.test(retried.description)) logger.info(`${method}: the first try had deleted it`);
    return retried;
  }
};
