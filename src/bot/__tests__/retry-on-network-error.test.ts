import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HttpError } from 'grammy';

vi.mock('../../utils/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));

const { retryOnNetworkError, FAST_FAILURE_MS } = await import('../retry-on-network-error.js');

type Prev = Parameters<typeof retryOnNetworkError>[0];
const OK = { ok: true, result: true };
const networkError = () => new HttpError('Network request failed', new Error('reset'));
const run = (prev: ReturnType<typeof vi.fn>, method: string, signal?: AbortSignal, payload: object = {}) => {
  const result = retryOnNetworkError(prev as unknown as Prev, method as Parameters<Prev>[0], payload, signal);
  // Settle before advancing timers, so a rejection isn't reported as unhandled.
  result.catch(() => {});
  return result;
};

describe('retryOnNetworkError', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(['deleteMessage', 'deleteMessages'])('retries %s once after a fast network error', async (method) => {
    const prev = vi.fn().mockRejectedValueOnce(networkError()).mockResolvedValue(OK);
    const result = run(prev, method);
    await vi.runAllTimersAsync();
    expect(await result).toEqual(OK);
    expect(prev).toHaveBeenCalledTimes(2);
  });

  it('gives up after the one retry', async () => {
    const prev = vi.fn().mockRejectedValue(networkError());
    const result = run(prev, 'deleteMessage');
    await vi.runAllTimersAsync();
    await expect(result).rejects.toBeInstanceOf(HttpError);
    expect(prev).toHaveBeenCalledTimes(2);
  });

  it('does not retry a request that stalled before failing', async () => {
    const prev = vi.fn().mockImplementation(async () => {
      vi.advanceTimersByTime(FAST_FAILURE_MS);
      throw networkError();
    });
    await expect(run(prev, 'deleteMessage')).rejects.toBeInstanceOf(HttpError);
    expect(prev).toHaveBeenCalledTimes(1);
  });

  it('does not retry once the caller aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const prev = vi.fn().mockRejectedValue(networkError());
    await expect(run(prev, 'deleteMessage', controller.signal)).rejects.toBeInstanceOf(HttpError);
    expect(prev).toHaveBeenCalledTimes(1);
  });

  // 12-16 and 12-20: the channel prompt for a forwarded post failed fast on the network.
  it('retries a send to a private chat (a prompt to the owner)', async () => {
    const prev = vi.fn().mockRejectedValueOnce(networkError()).mockResolvedValue(OK);
    const result = run(prev, 'sendMessage', undefined, { chat_id: 468074317, text: 'x' });
    await vi.runAllTimersAsync();
    expect(await result).toEqual(OK);
    expect(prev).toHaveBeenCalledTimes(2);
  });

  it.each([-1001234, '@channel', undefined])('never retries a send to a channel (%s), which could post twice', async (chatId) => {
    const prev = vi.fn().mockRejectedValue(networkError());
    await expect(run(prev, 'sendMessage', undefined, { chat_id: chatId })).rejects.toBeInstanceOf(HttpError);
    expect(prev).toHaveBeenCalledTimes(1);
  });

  // Telegram's refusals come back as an ok: false response, not a throw, inside the chain.
  it('passes an API refusal through without retrying', async () => {
    const refusal = { ok: false, error_code: 400, description: "Bad Request: message can't be deleted" };
    const prev = vi.fn().mockResolvedValue(refusal);
    expect(await run(prev, 'deleteMessage')).toEqual(refusal);
    expect(prev).toHaveBeenCalledTimes(1);
  });
});
