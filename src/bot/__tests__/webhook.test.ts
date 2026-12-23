import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Bot } from 'grammy';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebhookHandler, webhookSecret } from '../webhook.js';

const TOKEN = '123:test';

describe('webhook handler', () => {
  const handled = vi.fn();
  const bot = new Bot(TOKEN);
  let server: http.Server;

  beforeAll(async () => {
    vi.spyOn(bot, 'init').mockResolvedValue();
    vi.spyOn(bot, 'handleUpdate').mockImplementation(async (update) => handled(update));
    server = http.createServer(createWebhookHandler(bot));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  beforeEach(() => handled.mockClear());
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const post = (headers: Record<string, string>) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ update_id: 1 }),
    });

  it.each([
    ['no', {}],
    ['a wrong', { 'X-Telegram-Bot-Api-Secret-Token': webhookSecret('456:other') }],
  ])('answers 401 to a request with %s secret and does not handle it', async (_, headers) => {
    expect((await post(headers)).status).toBe(401);
    expect(handled).not.toHaveBeenCalled();
  });

  it('handles a request with the right secret', async () => {
    const res = await post({ 'X-Telegram-Bot-Api-Secret-Token': webhookSecret(TOKEN) });
    expect(res.status).toBe(200);
    expect(handled).toHaveBeenCalledWith({ update_id: 1 });
  });

  it('derives a secret Telegram accepts, without the token in it', () => {
    expect(webhookSecret(TOKEN)).toMatch(/^[0-9a-f]{64}$/);
  });
});
