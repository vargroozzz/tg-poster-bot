import { deflateSync } from 'node:zlib';
import { Bot } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { fromZonedTime } from 'date-fns-tz';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthGate } from '../auth-gate.js';

const OWNER_ID = 111;
const STRANGER_ID = 222;

const { getChannels, findSettings } = vi.hoisted(() => ({ getChannels: vi.fn(), findSettings: vi.fn() }));
vi.mock('../../database/models/posting-channel.model.js', () => ({ getActivePostingChannels: getChannels, PostingChannel: {} }));
vi.mock('../../database/models/bot-settings.model.js', () => ({ BotSettings: { find: findSettings } }));
vi.mock('../../utils/logger.js', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../bot.js', () => ({ bot: new Bot('123:test', { botInfo: { id: 1, is_bot: true, first_name: 'b', username: 'b' } as UserFromGetMe }) }));

const { bot } = await import('../bot.js');
const { ScheduledPost } = await import('../../database/models/scheduled-post.model.js');
const { QueueService } = await import('../../core/queue/queue.service.js');
const { postTag, quarterOf } = await import('../../core/queue/queue-map.js');
const { registerQueue } = await import('../handlers/callbacks/queue.js');
const { registerSleep } = await import('../handlers/callbacks/sleep.js');
const { DB_TIMEOUT_MS } = await import('../widget-query.js');
const { parseQueueMapRequest, replyWithQueueMap } = await import('../queue-map.js');
const { QUEUE_MAP_HTML } = await import('../queue-map.page.js');

type Payload = Record<string, unknown>;
const calls: Array<{ method: string; payload: Payload }> = [];
const refused = new Set<string>();
let messageId = 100;
bot.api.config.use(async (_prev, method, payload) => {
  calls.push({ method, payload: payload as Payload });
  return refused.has(method)
    ? { ok: false, error_code: 400, description: `Bad Request: ${method} refused` }
    : ({ ok: true, result: { message_id: messageId++ } } as never);
});
bot.use(createAuthGate(OWNER_ID));
// The other way round from callbacks/index.ts: which comes first must not matter.
registerSleep();
registerQueue();
bot.command('queue', replyWithQueueMap);

const CHANNEL = '-1001111111111';
const channel = (channelId: string, channelTitle: string, postInterval = 30) => ({ channelId, channelTitle, postInterval });
const kyiv = (time: string) => fromZonedTime(time, 'Europe/Kyiv');
type Stored = { _id: mongoose.Types.ObjectId; scheduledTime: Date; status: string; sameSlot: boolean; targetChannelId: string };
const post = (time: string, over: Partial<Stored> & { text?: string } = {}) => {
  const { text = 'hello', ...rest } = over;
  return {
    _id: new mongoose.Types.ObjectId(), scheduledTime: kyiv(time), status: 'pending', sameSlot: false,
    targetChannelId: CHANNEL, action: 'transform', content: { type: 'text', text }, originalForward: { messageId: 1, chatId: 1 }, ...rest,
  };
};
let stored: Array<ReturnType<typeof post>> = [];
const reads = vi.spyOn(ScheduledPost, 'find');
const byId = vi.spyOn(ScheduledPost, 'findById');

const user = (id: number) => ({ id, is_bot: false, first_name: 'u' });
const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'u' });
const query = (data: string, from = OWNER_ID): Update => ({
  update_id: 1,
  widget_query: { id: 'q1', from: user(from), chat: chat(from), message_id: 7, chat_instance: 'c', type: { type: 'data' }, data },
});
const command = (): Update => ({
  update_id: 2,
  message: {
    message_id: 3, date: 0, from: user(OWNER_ID), chat: chat(OWNER_ID), text: '/queue',
    entities: [{ type: 'bot_command', offset: 0, length: 6 }],
  },
});
const tap = (data: string, message = 3): Update => ({
  update_id: 3,
  callback_query: {
    id: 'c1', from: user(OWNER_ID), chat_instance: 'c', data,
    message: { message_id: message, date: 1, chat: chat(OWNER_ID), text: 'x' },
  },
} as Update);
const sent = (method: string) => calls.filter((call) => call.method === method).map((call) => call.payload);
const answers = () => sent('answerWidgetQuery').map(({ data }) => JSON.parse(String(data)));
const texts = () => sent('sendMessage').map(({ text }) => text);
const open = (target: ReturnType<typeof post>, minute = quarterOf(target.scheduledTime)) =>
  `map:open:${CHANNEL}:${minute}:${postTag(target)}`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(kyiv('2026-12-28T08:00:00'));
  calls.length = 0;
  refused.clear();
  stored = [];
  getChannels.mockReset().mockResolvedValue([channel(CHANNEL, 'News'), channel('-1002', 'Other', 60)]);
  findSettings.mockReset().mockResolvedValue([]);
  // Applies the channel and status filter, so a status left out of the query is missed here too.
  reads.mockReset().mockImplementation(((filter: { targetChannelId: string; status: { $in: string[] } }) => {
    const found = stored.filter((p) => p.targetChannelId === filter.targetChannelId && filter.status.$in.includes(p.status));
    return { sort: () => ({ lean: async () => found }) };
  }) as never);
  byId.mockReset().mockImplementation((async (id: string) => stored.find((p) => p._id.toString() === id) ?? null) as never);
});
afterEach(() => vi.useRealTimers());

describe('queue map: requests', () => {
  it('reads the three kinds of channel id', () => {
    expect(parseQueueMapRequest(`map:day:${CHANNEL}:20261228`)).toEqual({ kind: 'day', channelId: CHANNEL, date: '20261228' });
    expect(parseQueueMapRequest('map:day:@some_channel:20261228')).toMatchObject({ channelId: '@some_channel' });
    expect(parseQueueMapRequest('map:open:12:29000000:aB-_')).toEqual({ kind: 'open', channelId: '12', minute: 29000000, tag: 'aB-_' });
  });

  it.each([
    'map:', 'map:day', `map:day:${CHANNEL}`, `map:day:${CHANNEL}:2026122`, `map:day:${CHANNEL}:20261340`, `map:day:${CHANNEL}:20260229`,
    'map:day:$ne:20261228', `map:day:${CHANNEL}:20261228:1`, `map:open:${CHANNEL}:1:abc`, `map:open:${CHANNEL}:-5:abcd`,
    `map:open:${CHANNEL}:999999999:abcd`, `map:open:${CHANNEL}:1:ab.d`, 'map:off', 'map:get',
  ])('answers "%s" with an error and reads nothing', async (data) => {
    await bot.handleUpdate(query(data));
    expect(answers()).toEqual([{ error: expect.any(String) }]);
    expect(getChannels).not.toHaveBeenCalled();
  });

  it('answers with the channel’s day, in three reads', async () => {
    stored = [post('2026-12-29T10:00:01'), post('2026-12-29T10:00:01', { targetChannelId: '-1002' })];
    await bot.handleUpdate(query(`map:day:${CHANNEL}:20261229`));
    expect(answers()).toEqual([expect.objectContaining({ c: CHANNEL, t: 'News', d: '20261229', g: postTag(stored[0]), q: 1 })]);
    expect([getChannels, findSettings, reads].map((read) => read.mock.calls.length)).toEqual([1, 1, 1]);
    expect(calls).toHaveLength(1);
  });

  it('shows the first channel when the asked one is gone', async () => {
    await bot.handleUpdate(query('map:day:-999:20261228'));
    expect(answers()[0]).toMatchObject({ c: CHANNEL });
  });

  it('answers the largest accepted times', async () => {
    await bot.handleUpdate(query(`map:open:${CHANNEL}:99999999:abcd`));
    await bot.handleUpdate(query(`map:day:${CHANNEL}:99991231`));
    expect(answers()).toHaveLength(2);
  });
});

describe('queue map: opening a post', () => {
  it('sends the preview with its usual buttons, and Delete edits no message of the map', async () => {
    const target = post('2026-12-28T10:00:01');
    stored = [target];
    await bot.handleUpdate(query(open(target)));
    expect(answers()).toEqual([expect.objectContaining({ msg: expect.stringContaining('on its way') })]);
    await vi.waitFor(() => expect(texts()).toEqual(['hello', 'Previewing scheduled post:']));
    expect(JSON.stringify(sent('sendMessage')[1].reply_markup)).toContain(`queue:del:${target._id}`);

    await vi.waitFor(async () => {
      // The control message's id is known once its preview is saved.
      const { getQueuePreview } = await import('../handlers/callbacks/queue-preview-state.js');
      expect(getQueuePreview(OWNER_ID, messageId - 1)).toMatchObject({ postId: target._id.toString() });
    });
    reads.mockReturnValue({ sort: async () => [] } as never);
    vi.spyOn(QueueService.prototype, 'deleteAndCascade').mockResolvedValueOnce({ keptReplies: 0, droppedReplies: 0 } as never);
    await bot.handleUpdate(tap(`queue:del:${target._id}`, messageId - 1));
    expect(sent('deleteMessage')).toHaveLength(2);
    expect(sent('editMessageText')).toEqual([]);
  });

  it('sends a slot’s post and then its same-slot replies', async () => {
    stored = [
      post('2026-12-28T10:00:01', { text: 'parent' }),
      post('2026-12-28T10:00:01', { text: 'reply', sameSlot: true, status: 'waiting_parent' }),
      post('2026-12-28T10:30:01', { text: 'later' }),
    ];
    await bot.handleUpdate(query(open(stored[0])));
    await vi.waitFor(() => expect(texts()).toHaveLength(4));
    expect(texts().filter((text) => text !== 'Previewing scheduled post:')).toEqual(['parent', 'reply']);
  });

  it('says where a moved post went, and shows the day as it is now', async () => {
    const target = post('2026-12-28T10:30:01');
    stored = [target];
    await bot.handleUpdate(query(open(target, quarterOf(kyiv('2026-12-28T10:00:01')))));
    expect(answers()).toEqual([expect.objectContaining({ msg: 'That post moved to 28 Dec, 10:30. Tap it there.', bad: true, g: postTag(target) })]);
    expect(texts()).toEqual([]);
  });

  it.each(['posted', 'failed', 'deleted'])('says so when the post is %s, even with another in its slot', async (status) => {
    const target = post('2026-12-28T10:00:01', { status });
    stored = [...(status === 'deleted' ? [] : [target]), post('2026-12-28T10:00:01')];
    await bot.handleUpdate(query(open(target)));
    expect(answers()).toEqual([expect.objectContaining({ msg: expect.stringContaining('no longer in the queue'), bad: true })]);
    expect(texts()).toEqual([]);
  });

  it('says so when the post is being published', async () => {
    stored = [post('2026-12-28T10:00:01', { status: 'publishing' })];
    await bot.handleUpdate(query(open(stored[0])));
    expect(answers()).toEqual([expect.objectContaining({ msg: expect.stringContaining('going out right now') })]);
    expect(texts()).toEqual([]);
  });

  it('says so when the post goes between the answer and the preview', async () => {
    stored = [post('2026-12-28T10:00:01')];
    byId.mockResolvedValue(null);
    await bot.handleUpdate(query(open(stored[0])));
    await vi.waitFor(() => expect(texts()).toEqual([expect.stringContaining('no longer in the queue')]));
  });

  it('a slow preview does not hold the handler', async () => {
    stored = [post('2026-12-28T10:00:01')];
    byId.mockReturnValue(new Promise(() => {}) as never);
    await bot.handleUpdate(query(open(stored[0])));
    expect(answers()).toHaveLength(1);
  });
});

describe('queue map: every query is answered', () => {
  it.each([`map:day:${CHANNEL}:20261228`, `map:open:${CHANNEL}:29000000:abcd`])('when the database fails: %s', async (data) => {
    reads.mockImplementation(() => { throw new Error('db down'); });
    await bot.handleUpdate(query(data));
    expect(answers()).toEqual([{ error: expect.any(String) }]);
  });

  it.each([`map:day:${CHANNEL}:20261228`, `map:open:${CHANNEL}:29000000:abcd`])('when the database hangs: %s', async (data) => {
    vi.useRealTimers();
    vi.useFakeTimers();
    getChannels.mockReturnValue(new Promise(() => {}));
    const handled = bot.handleUpdate(query(data));
    await vi.advanceTimersByTimeAsync(DB_TIMEOUT_MS);
    await handled;
    expect(answers()).toEqual([{ error: expect.any(String) }]);
  });

  it('without any channel', async () => {
    getChannels.mockResolvedValue([]);
    await bot.handleUpdate(query(`map:day:${CHANNEL}:20261228`));
    expect(answers()).toEqual([{ error: expect.stringContaining('/addchannel') }]);
  });

  it('and refused to a non-owner', async () => {
    await bot.handleUpdate(query(`map:day:${CHANNEL}:20261228`, STRANGER_ID));
    expect(answers()).toEqual([{ error: '⛔️ Not authorized.' }]);
    expect(getChannels).not.toHaveBeenCalled();
  });

  it('a dial’s query still goes to the dial, once', async () => {
    await bot.handleUpdate(query('get'));
    expect(answers()).toEqual([{ window: null }]);
    expect(getChannels).not.toHaveBeenCalled();
  });
});

describe('/queue', () => {
  it('sends the map of the first channel, today', async () => {
    await bot.handleUpdate(command());
    expect(sent('sendWidget')).toEqual([expect.objectContaining({ allow_queries: true, html: QUEUE_MAP_HTML })]);
    expect(JSON.parse(String(sent('sendWidget')[0].chat_data))).toMatchObject({ c: CHANNEL, d: '20261228' });
    expect(JSON.stringify(sent('sendWidget')[0].reply_markup)).toContain('queue:list');
    expect(sent('sendMessage')).toEqual([]);
  });

  it.each([
    ['the widget is refused', () => refused.add('sendWidget')],
    ['the map can’t be built', () => reads.mockImplementation(() => { throw new Error('db'); })],
  ])('sends the channel list when %s', async (_, breakIt) => {
    breakIt();
    await bot.handleUpdate(command());
    expect(JSON.stringify(sent('sendMessage'))).toContain(`queue:ch:${CHANNEL}:1`);
  });

  it('the button under the map sends the channel list as a new message', async () => {
    await bot.handleUpdate(tap('queue:list'));
    expect(JSON.stringify(sent('sendMessage'))).toContain(`queue:ch:${CHANNEL}:1`);
    expect(sent('editMessageText')).toEqual([]);
  });

  it('asks for a channel when there is none', async () => {
    getChannels.mockResolvedValue([]);
    await bot.handleUpdate(command());
    expect(texts()).toEqual([expect.stringContaining('/addchannel')]);
  });
});

describe('queue map: sizes', () => {
  it('the page is within Telegram’s limits', () => {
    expect(Buffer.byteLength(QUEUE_MAP_HTML)).toBeLessThanOrEqual(32768);
    // Node's zlib can count a few dozen bytes less than Telegram's, hence the margin under 4096.
    expect(deflateSync(QUEUE_MAP_HTML, { level: 9 }).length).toBeLessThanOrEqual(4000);
  });

  // 25 hours of 15-minute slots, all filled, the longest ids and titles, and the longest message.
  it.each(['😀', '"', '\u0001'])('a state, answer and request fit at their largest (title of %j)', async (character) => {
    vi.setSystemTime(kyiv('2026-10-24T12:00:00'));
    const id = (n: number) => `@${String(n).padStart(32, 'c')}`;
    getChannels.mockResolvedValue(Array.from({ length: 100 }, (_, n) => channel(id(n), character.repeat(128), 15)));
    const midnight = kyiv('2026-10-25T00:00:01').getTime();
    stored = Array.from({ length: 600 }, (_, i) => ({
      ...post('2026-10-25T00:00:01', { targetChannelId: id(99) }), scheduledTime: new Date(midnight + (i % 100) * 900_000),
    }));
    await bot.handleUpdate(query(`map:day:${id(99)}:20261025`));
    expect(answers()[0]).toMatchObject({ k: '6'.repeat(100), x: [240, -60] });
    const request = `map:open:${id(99)}:${quarterOf(stored[0].scheduledTime)}:${postTag(stored[0])}`;
    await bot.handleUpdate(query(request));
    expect(answers()[1].msg).toContain('first 5 of 6');
    await bot.handleUpdate(query(`map:open:${id(99)}:${quarterOf(stored[0].scheduledTime)}:zzzz`));
    expect(answers()[2].msg).toContain('no longer in the queue');
    sent('answerWidgetQuery').forEach(({ data }) => expect(Buffer.byteLength(String(data))).toBeLessThanOrEqual(1024));
    expect(Buffer.byteLength(request)).toBeLessThanOrEqual(64);
  });
});
