import { deflateSync } from 'node:zlib';
import { Bot } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthGate } from '../auth-gate.js';

const OWNER_ID = 111;
const STRANGER_ID = 222;

const { findOneAndUpdate, find } = vi.hoisted(() => ({ findOneAndUpdate: vi.fn(), find: vi.fn() }));
vi.mock('../../database/models/bot-settings.model.js', () => ({ BotSettings: { findOneAndUpdate, find } }));
vi.mock('../../utils/logger.js', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../bot.js', () => ({ bot: new Bot('123:test', { botInfo: { id: 1, is_bot: true, first_name: 'b', username: 'b' } as UserFromGetMe }) }));

const { bot } = await import('../bot.js');
const { registerSleep } = await import('../handlers/callbacks/sleep.js');
const { ANSWER_TIMEOUT_MS, DB_TIMEOUT_MS } = await import('../widget-query.js');
const { parseSleepDialRequest, replyWithSleepSettings } = await import('../sleep-dial.js');
const { SLEEP_DIAL_HTML } = await import('../sleep-dial.page.js');
const { saveSleepSettings } = await import('../../utils/sleep-window.js');

type Payload = Record<string, unknown>;
const calls: Array<{ method: string; payload: Payload }> = [];
const refused = new Set<string>();
let slowEdit: Promise<void> | undefined;
bot.api.config.use(async (_prev, method, payload) => {
  calls.push({ method, payload: payload as Payload });
  if (method === 'editMessageCaption') await slowEdit;
  return refused.has(method)
    ? { ok: false, error_code: 400, description: `Bad Request: ${method} refused` }
    : ({ ok: true, result: true } as never);
});
bot.use(createAuthGate(OWNER_ID));
registerSleep();
bot.command('sleep', replyWithSleepSettings);

const user = (id: number) => ({ id, is_bot: false, first_name: 'u' });
const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'u' });
const query = (data: string, from = OWNER_ID): Update => ({
  update_id: 1,
  widget_query: { id: 'q1', from: user(from), chat: chat(from), message_id: 7, chat_instance: 'c', type: { type: 'data' }, data },
});
const sent = (method: string) => calls.filter((call) => call.method === method).map((call) => call.payload);
const answers = () => sent('answerWidgetQuery').map(({ data }) => JSON.parse(String(data)));
const savedSettings = () => Object.fromEntries(findOneAndUpdate.mock.calls.map(([, { key, value }]) => [key, value]));
const store = (settings: Record<string, string>) =>
  find.mockResolvedValue(Object.entries(settings).map(([key, value]) => ({ key, value })));

const INVALID = ['save:9:1', 'save:5:5', 'save:22:6', 'save:0:24', 'save:1:99', 'save:-1:5', 'save:1.5:5', 'save:1:', 'save:1:9:3', ' off', 'on', ''];

beforeEach(() => {
  calls.length = 0;
  refused.clear();
  slowEdit = undefined;
  findOneAndUpdate.mockReset().mockResolvedValue(null);
  store({});
});
afterEach(() => vi.useRealTimers());

describe('sleep dial: requests', () => {
  it.each([
    ['save:1:9', { startHour: 1, endHour: 9 }],
    ['save:0:23', { startHour: 0, endHour: 23 }],
    ['off', null],
  ])('accepts %s', (data, expected) => expect(parseSleepDialRequest(data)).toEqual(expected));

  it.each(INVALID)('answers "%s" with an error and saves nothing', async (data) => {
    await bot.handleUpdate(query(data));
    expect(answers()).toEqual([{ error: expect.any(String) }]);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('the shared save refuses a window across midnight', async () => {
    await expect(saveSleepSettings({ startHour: 22, endHour: 6 })).rejects.toThrow('Invalid sleep window');
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('saves a window, answers with it and updates the message', async () => {
    store({ sleep_enabled: 'true', sleep_start: '2', sleep_end: '8' });
    await bot.handleUpdate(query('save:2:8'));
    expect(savedSettings()).toEqual({ sleep_enabled: 'true', sleep_start: '2', sleep_end: '8' });
    expect(answers()).toEqual([{ window: { startHour: 2, endHour: 8 } }]);
    await vi.waitFor(() => expect(sent('editMessageCaption')).toHaveLength(1));
    expect(sent('editMessageWidgetData')).toEqual([
      expect.objectContaining({ chat_id: OWNER_ID, message_id: 7, chat_data: '{"startHour":2,"endHour":8}' }),
    ]);
    expect(sent('editMessageCaption')[0]).toMatchObject({ caption: expect.stringContaining('02:00 – 08:00') });
  });

  it('turns sleep off and keeps the stored hours', async () => {
    await bot.handleUpdate(query('off'));
    expect(savedSettings()).toEqual({ sleep_enabled: 'false' });
    expect(answers()).toEqual([{ window: null }]);
    await vi.waitFor(() => expect(sent('editMessageWidgetData')[0]).toMatchObject({ chat_data: 'null' }));
  });

  it('reads the stored window without saving', async () => {
    store({ sleep_enabled: 'true', sleep_start: '3', sleep_end: '10' });
    await bot.handleUpdate(query('get'));
    expect(answers()).toEqual([{ window: { startHour: 3, endHour: 10 } }]);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(sent('editMessageCaption')).toHaveLength(1));
  });

  it('a slow edit neither holds the handler nor lands after a newer one', async () => {
    let release = (): void => {};
    slowEdit = new Promise((resolve) => { release = resolve; });
    store({ sleep_enabled: 'true', sleep_start: '1', sleep_end: '9' });
    await bot.handleUpdate(query('save:1:9'));
    await vi.waitFor(() => expect(sent('editMessageCaption')).toHaveLength(1));
    store({ sleep_enabled: 'false' });
    await bot.handleUpdate(query('off'));
    expect(answers()).toHaveLength(2);
    expect(sent('editMessageCaption')).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(sent('editMessageWidgetData').map((edit) => edit.chat_data)).toEqual(['{"startHour":1,"endHour":9}', 'null']));
  });
});

describe('sleep dial: every query is answered', () => {
  it('when the save fails', async () => {
    findOneAndUpdate.mockRejectedValue(new Error('db down'));
    await bot.handleUpdate(query('save:1:9'));
    expect(answers()).toEqual([{ error: expect.any(String) }]);
    expect(sent('editMessageWidgetData')).toEqual([]);
  });

  it('when the save hangs, well within 15 s', async () => {
    vi.useFakeTimers();
    findOneAndUpdate.mockReturnValue(new Promise(() => {}));
    const handled = bot.handleUpdate(query('save:1:9'));
    await vi.advanceTimersByTimeAsync(DB_TIMEOUT_MS);
    await handled;
    expect(DB_TIMEOUT_MS + ANSWER_TIMEOUT_MS).toBeLessThan(10_000);
    expect(answers()).toEqual([{ error: expect.any(String) }]);
  });

  it('once, when updating the message fails', async () => {
    refused.add('editMessageWidgetData').add('editMessageCaption');
    await bot.handleUpdate(query('save:1:9'));
    await vi.waitFor(() => expect(sent('editMessageCaption')).toHaveLength(1));
    expect(answers()).toEqual([{ window: { startHour: 1, endHour: 9 } }]);
  });

  it.each(['get', 'save:1:9', 'off', 'anything'])('and refused to a non-owner: %s', async (data) => {
    await bot.handleUpdate(query(data, STRANGER_ID));
    expect(answers()).toEqual([{ error: '⛔️ Not authorized.' }]);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });
});

describe('/sleep', () => {
  const command = (): Update => ({
    update_id: 2,
    message: {
      message_id: 3, date: 0, from: user(OWNER_ID), chat: chat(OWNER_ID), text: '/sleep',
      entities: [{ type: 'bot_command', offset: 0, length: 6 }],
    },
  });
  const tap = (data: string): Update => ({
    update_id: 3,
    callback_query: {
      id: 'c1', from: user(OWNER_ID), chat_instance: 'c', data,
      message: { message_id: 3, date: 1, chat: chat(OWNER_ID), text: 'x' },
    },
  } as Update);

  it.each([
    [{ sleep_enabled: 'true', sleep_start: '3', sleep_end: '10' }, '{"startHour":3,"endHour":10}'],
    [{ sleep_enabled: 'false', sleep_start: '3', sleep_end: '10' }, 'null'],
  ])('sends the dial with the current state (%o)', async (settings, chatData) => {
    store(settings);
    await bot.handleUpdate(command());
    expect(sent('sendWidget')).toEqual([expect.objectContaining({ chat_data: chatData, allow_queries: true })]);
    expect(sent('sendMessage')).toEqual([]);
  });

  it('falls back to the buttons when the widget is refused', async () => {
    refused.add('sendWidget');
    await bot.handleUpdate(command());
    expect(JSON.stringify(sent('sendMessage'))).toContain('sleep:enable');
  });

  it('the button under the dial opens the button flow, which still saves', async () => {
    await bot.handleUpdate(tap('sleep:buttons'));
    expect(JSON.stringify(sent('sendMessage'))).toContain('sleep:enable');
    await bot.handleUpdate(tap('sleep:confirm:1:7'));
    expect(savedSettings()).toEqual({ sleep_enabled: 'true', sleep_start: '1', sleep_end: '7' });
    await bot.handleUpdate(tap('sleep:disable'));
    expect(savedSettings()).toMatchObject({ sleep_enabled: 'false' });
    expect(sent('editMessageText')).toHaveLength(2);
  });
});

describe('sleep dial: page', () => {
  it('is within Telegram’s size limits', () => {
    expect(Buffer.byteLength(SLEEP_DIAL_HTML)).toBeLessThanOrEqual(32768);
    // Node's zlib can count a few dozen bytes less than Telegram's, hence the margin under 4096.
    expect(deflateSync(SLEEP_DIAL_HTML, { level: 9 }).length).toBeLessThanOrEqual(4000);
  });
});
