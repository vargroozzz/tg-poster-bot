import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GrammyError, HttpError, type Api } from 'grammy';
import type { IScheduledPost } from '../../../database/models/scheduled-post.model.js';

// In-memory store backing ScheduledPost & ScheduledPostRepository so we can test the full
// schedule → publish → unblock → same-slot reply → retry/restart lifecycle without MongoDB.
interface StoredPost {
  _id: string;
  scheduledTime: Date;
  targetChannelId: string;
  telegramScheduledMessageId?: number;
  originalForward: IScheduledPost['originalForward'];
  content: IScheduledPost['content'];
  action: IScheduledPost['action'];
  rawContent?: IScheduledPost['rawContent'];
  textHandling?: IScheduledPost['textHandling'];
  selectedUserId?: number | null;
  customText?: string;
  textAbove?: boolean;
  spoilers?: boolean[];
  status: IScheduledPost['status'];
  publishingAt?: Date;
  postedAt?: Date;
  error?: string;
  retryMetadata?: IScheduledPost['retryMetadata'];
  parentPostId?: string;
  sameSlot: boolean;
  slotPostId?: string;
  replyToMessageId?: number;
  replyToChannelId?: string;
  createdAt: Date;
  updateOne: (patch: Record<string, unknown>) => Promise<void>;
}

const store: StoredPost[] = [];
let nextId = 1;
const slotTime = new Date('2026-12-23T12:00:01.000Z');

const wrapDoc = (raw: Omit<StoredPost, 'updateOne'>): StoredPost => {
  const doc: StoredPost = {
    ...raw,
    async updateOne(patch: Record<string, unknown>) {
      Object.assign(doc, patch);
    },
  };
  return doc;
};

vi.mock('../../../config/index.js', () => ({ config: { authorizedUserId: 1001 } }));
vi.mock('../../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../utils/time-slots.js', () => ({
  findNextAvailableSlot: vi.fn().mockImplementation(() => Promise.resolve(slotTime)),
  formatSlotTime: vi.fn().mockReturnValue('14:00'),
}));
vi.mock('../../../database/models/user-nickname.model.js', () => ({
  getUserNickname: vi.fn().mockResolvedValue(null),
}));
vi.mock('../../../database/models/posting-channel.model.js', () => ({
  PostingChannel: { findOne: vi.fn().mockResolvedValue(null) },
}));
vi.mock('../../../services/transformer.service.js', () => ({
  transformerService: {
    transformContent: vi.fn().mockImplementation((content) => Promise.resolve(content)),
  },
}));

vi.mock('../../../database/models/scheduled-post.model.js', () => ({
  PENDING: 'pending',
  PUBLISHING: 'publishing',
  WAITING_PARENT: 'waiting_parent',
  POSTED: 'posted',
  FAILED: 'failed',
  ScheduledPost: {},
}));

const mockRepoMethods = {
  create: vi.fn().mockImplementation((data: Partial<StoredPost>) => {
    const doc = wrapDoc({
      _id: `post-${nextId++}`,
      scheduledTime: data.scheduledTime ?? slotTime,
      targetChannelId: data.targetChannelId ?? '-1001',
      originalForward: data.originalForward ?? { chatId: 1, messageId: 1 },
      content: data.content ?? { type: 'text', text: '' },
      action: data.action ?? 'transform',
      status: data.status ?? 'pending',
      sameSlot: data.sameSlot ?? false,
      slotPostId: data.slotPostId,
      parentPostId: data.parentPostId,
      replyToMessageId: data.replyToMessageId,
      replyToChannelId: data.replyToChannelId,
      textHandling: data.textHandling,
      selectedUserId: data.selectedUserId,
      customText: data.customText,
      textAbove: data.textAbove,
      spoilers: data.spoilers,
      rawContent: data.rawContent,
      createdAt: data.createdAt ?? new Date(),
    });
    store.push(doc);
    return Promise.resolve(doc);
  }),
  deletePending: vi.fn().mockImplementation((id: string) => {
    const idx = store.findIndex((p) => p._id === id);
    if (idx >= 0) store.splice(idx, 1);
    return Promise.resolve(idx >= 0);
  }),
  settleRepliesOf: vi.fn().mockResolvedValue('waiting'),
  unblockSeparatedReplies: vi
    .fn()
    .mockImplementation((parentPostId: string, parentMessageId: number, parentChannelId: string) => {
      store
        .filter((p) => p.parentPostId === parentPostId && p.status === 'waiting_parent')
        .forEach((p) => {
          p.replyToMessageId = parentMessageId;
          p.replyToChannelId = parentChannelId;
          p.status = 'pending';
        });
      return Promise.resolve();
    }),
  findDueSameSlotReplies: vi.fn().mockImplementation((parentPostId: string) =>
    Promise.resolve(
      store.filter((p) => p.parentPostId === parentPostId && p.sameSlot && p.status === 'pending')
    )
  ),
  findDuePosts: vi.fn().mockImplementation((limit: number = 10) => {
    const now = new Date();
    return Promise.resolve(
      store.filter((p) => p.status === 'pending' && p.scheduledTime <= now).slice(0, limit)
    );
  }),
  claimPost: vi.fn().mockImplementation((postId: string, now: Date = new Date()) => {
    const doc = store.find((p) => p._id === postId && p.status === 'pending');
    if (!doc) return Promise.resolve(null);
    doc.status = 'publishing';
    doc.publishingAt = now;
    return Promise.resolve(doc);
  }),
  releaseClaimForRetry: vi.fn().mockImplementation((postId: string, retryMetadata: StoredPost['retryMetadata']) => {
    const doc = store.find((p) => p._id === postId && p.status === 'publishing');
    if (!doc) return Promise.resolve(false);
    doc.status = 'pending';
    doc.retryMetadata = retryMetadata;
    delete doc.publishingAt;
    return Promise.resolve(true);
  }),
  markClaimPosted: vi.fn().mockImplementation((postId: string, telegramMessageId: number, postedAt: Date = new Date()) => {
    const doc = store.find((p) => p._id === postId && p.status === 'publishing');
    if (!doc) return Promise.resolve(false);
    doc.status = 'posted';
    doc.postedAt = postedAt;
    doc.telegramScheduledMessageId = telegramMessageId;
    delete doc.publishingAt;
    return Promise.resolve(true);
  }),
  markClaimFailed: vi.fn().mockImplementation((post: Pick<StoredPost, '_id'>, error: string) => {
    const doc = store.find((p) => p._id === post._id && p.status === 'publishing');
    if (!doc) return Promise.resolve(false);
    doc.status = 'failed';
    doc.error = error;
    delete doc.publishingAt;
    return Promise.resolve(true);
  }),
  findStalePublishing: vi.fn().mockResolvedValue([]),
  failStaleClaim: vi.fn().mockResolvedValue(false),
  repairStuckWaitingReplies: vi.fn().mockResolvedValue(0),
  failWaitingReplies: vi.fn().mockResolvedValue(0),
};

vi.mock('../../../database/repositories/scheduled-post.repository.js', () => ({
  PARENT_FAILED: 'The post it replies to failed to publish',
  STALE_CLAIM_ERROR: 'Publishing was interrupted',
  ScheduledPostRepository: vi.fn().mockImplementation(() => mockRepoMethods),
}));

const { PostSchedulerService } = await import('../post-scheduler.service.js');
const { PostWorkerService } = await import('../../../services/post-worker.service.js');

// Access private processScheduledPosts for deterministic worker-cycle testing.
const runWorkerCycle = (worker: InstanceType<typeof PostWorkerService>): Promise<void> =>
  (worker as unknown as { processScheduledPosts: () => Promise<void> }).processScheduledPosts();

beforeEach(() => {
  store.length = 0;
  nextId = 1;
  vi.clearAllMocks();
  mockRepoMethods.create.mockImplementation((data: Partial<StoredPost>) => {
    const doc = wrapDoc({
      _id: `post-${nextId++}`,
      scheduledTime: data.scheduledTime ?? slotTime,
      targetChannelId: data.targetChannelId ?? '-1001',
      originalForward: data.originalForward ?? { chatId: 1, messageId: 1 },
      content: data.content ?? { type: 'text', text: '' },
      action: data.action ?? 'transform',
      status: data.status ?? 'pending',
      sameSlot: data.sameSlot ?? false,
      slotPostId: data.slotPostId,
      parentPostId: data.parentPostId,
      replyToMessageId: data.replyToMessageId,
      replyToChannelId: data.replyToChannelId,
      textHandling: data.textHandling,
      selectedUserId: data.selectedUserId,
      customText: data.customText,
      textAbove: data.textAbove,
      spoilers: data.spoilers,
      rawContent: data.rawContent,
      createdAt: data.createdAt ?? new Date(),
    });
    store.push(doc);
    return Promise.resolve(doc);
  });
});

describe('Forward-and-reply scheduling and publishing', () => {
  it('publishes a text-only reply as forwarded original + reply to it in one slot, keeping the quote', async () => {
    const scheduler = new PostSchedulerService();
    const { forwardPostId, replyPostId } = await scheduler.scheduleForwardAndReply({
      targetChannelId: '-100999',
      parentForwardInfo: { chatId: 1001, messageId: 50, fromChannelId: -100500, fromChannelTitle: 'Source' },
      parentContent: { type: 'text', text: 'Original channel post' },
      replyAction: 'transform',
      replyForwardInfo: { chatId: 1001, messageId: 51, replyQuote: { text: 'channel post', position: 9 } },
      replyContent: { type: 'text', text: 'My take on this' },
      textHandling: 'keep',
    });

    expect(store).toHaveLength(2);
    expect(store[0]).toMatchObject({
      _id: forwardPostId,
      action: 'forward',
      sameSlot: false,
      status: 'pending',
    });
    expect(store[1]).toMatchObject({
      _id: replyPostId,
      action: 'transform',
      parentPostId: forwardPostId,
      sameSlot: true,
      slotPostId: forwardPostId,
      status: 'waiting_parent',
      scheduledTime: store[0].scheduledTime,
    });

    const forwardMessage = vi.fn().mockResolvedValue({ message_id: 700 });
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 701 });
    const worker = new PostWorkerService({ forwardMessage, sendMessage } as unknown as Api);

    await runWorkerCycle(worker);

    expect(forwardMessage).toHaveBeenCalledTimes(1);
    expect(forwardMessage).toHaveBeenCalledWith('-100999', 1001, 50);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      '-100999',
      'My take on this',
      expect.objectContaining({
        reply_parameters: {
          chat_id: -100999,
          message_id: 700,
          quote: 'channel post',
          quote_position: 9,
        },
      })
    );
    expect(store[0].status).toBe('posted');
    expect(store[1].status).toBe('posted');
  });

  it('drops only the quote when Telegram rejects it on the reply to the forward', async () => {
    const scheduler = new PostSchedulerService();
    await scheduler.scheduleForwardAndReply({
      targetChannelId: '-100999',
      parentForwardInfo: { chatId: 1001, messageId: 50 },
      parentContent: { type: 'text', text: 'Original' },
      replyAction: 'transform',
      replyForwardInfo: { chatId: 1001, messageId: 51, replyQuote: { text: 'bad quote', position: 0 } },
      replyContent: { type: 'text', text: 'My reply' },
      textHandling: 'keep',
    });

    const forwardMessage = vi.fn().mockResolvedValue({ message_id: 700 });
    const quoteRefusal = new GrammyError(
      'Call failed!',
      { ok: false, error_code: 400, description: 'Bad Request: QUOTE_TEXT_INVALID' },
      'sendMessage',
      {}
    );
    const sendMessage = vi.fn().mockRejectedValueOnce(quoteRefusal).mockResolvedValue({ message_id: 701 });
    const worker = new PostWorkerService({ forwardMessage, sendMessage } as unknown as Api);

    await runWorkerCycle(worker);

    expect(forwardMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[0][2].reply_parameters).toMatchObject({ message_id: 700, quote: 'bad quote' });
    expect(sendMessage.mock.calls[1][2].reply_parameters).toEqual({ chat_id: -100999, message_id: 700 });
  });

  it('forwards an entire album original and publishes a media reply to its first message', async () => {
    const scheduler = new PostSchedulerService();
    await scheduler.scheduleForwardAndReply({
      targetChannelId: '-100999',
      parentForwardInfo: { chatId: 1001, messageId: 60, mediaGroupMessageIds: [60, 61, 62] },
      parentContent: {
        type: 'media_group',
        mediaGroup: [
          { type: 'photo', fileId: 'p1' },
          { type: 'photo', fileId: 'p2' },
          { type: 'photo', fileId: 'p3' },
        ],
      },
      replyAction: 'transform',
      replyForwardInfo: { chatId: 1001, messageId: 70 },
      replyContent: { type: 'photo', fileId: 'reply-photo', text: 'Photo reply caption' },
      textHandling: 'keep',
    });

    const forwardMessages = vi.fn().mockResolvedValue([{ message_id: 800 }, { message_id: 801 }, { message_id: 802 }]);
    const sendPhoto = vi.fn().mockResolvedValue({ message_id: 803 });
    const worker = new PostWorkerService({ forwardMessages, sendPhoto } as unknown as Api);

    await runWorkerCycle(worker);

    expect(forwardMessages).toHaveBeenCalledWith('-100999', 1001, [60, 61, 62]);
    expect(sendPhoto).toHaveBeenCalledWith(
      '-100999',
      'reply-photo',
      expect.objectContaining({
        caption: 'Photo reply caption',
        reply_parameters: { chat_id: -100999, message_id: 800 },
      })
    );
  });

  it('does not forward the original twice when the reply hits a transient error or the worker restarts between them', async () => {
    const scheduler = new PostSchedulerService();
    await scheduler.scheduleForwardAndReply({
      targetChannelId: '-100999',
      parentForwardInfo: { chatId: 1001, messageId: 50 },
      parentContent: { type: 'text', text: 'Original' },
      replyAction: 'transform',
      replyForwardInfo: { chatId: 1001, messageId: 51 },
      replyContent: { type: 'text', text: 'Reply text' },
      textHandling: 'keep',
    });

    const forwardMessage = vi.fn().mockResolvedValue({ message_id: 900 });
    const transient = new HttpError("Network request for 'sendMessage' failed!", new Error('ECONNRESET'));
    const sendMessage = vi.fn().mockRejectedValueOnce(transient).mockResolvedValue({ message_id: 901 });
    const api = { forwardMessage, sendMessage } as unknown as Api;

    // Cycle 1: forward succeeds, reply hits a transient error and stays pending.
    await runWorkerCycle(new PostWorkerService(api));
    expect(forwardMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(store[0].status).toBe('posted');
    expect(store[1].status).toBe('pending');
    expect(store[1].replyToMessageId).toBe(900);

    // Cycle 2 (fresh worker instance, as after a restart): only the reply runs; forward is NOT repeated.
    await runWorkerCycle(new PostWorkerService(api));
    expect(forwardMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenLastCalledWith(
      '-100999',
      'Reply text',
      expect.objectContaining({ reply_parameters: { chat_id: -100999, message_id: 900 } })
    );
    expect(store[1].status).toBe('posted');
  });

  it('rolls back the parent forward if scheduling the child reply fails', async () => {
    mockRepoMethods.create
      .mockImplementationOnce((data: Partial<StoredPost>) => {
        const doc = wrapDoc({
          _id: 'post-parent',
          scheduledTime: data.scheduledTime ?? slotTime,
          targetChannelId: data.targetChannelId ?? '-100999',
          originalForward: data.originalForward ?? { chatId: 1001, messageId: 50 },
          content: data.content ?? { type: 'text', text: '' },
          action: 'forward',
          status: 'pending',
          sameSlot: false,
          createdAt: new Date(),
        });
        store.push(doc);
        return Promise.resolve(doc);
      })
      .mockRejectedValueOnce(new Error('DB write failed'));

    const scheduler = new PostSchedulerService();
    await expect(
      scheduler.scheduleForwardAndReply({
        targetChannelId: '-100999',
        parentForwardInfo: { chatId: 1001, messageId: 50 },
        parentContent: { type: 'text', text: 'Original' },
        replyAction: 'transform',
        replyForwardInfo: { chatId: 1001, messageId: 51 },
        replyContent: { type: 'text', text: 'Reply' },
        textHandling: 'keep',
      })
    ).rejects.toThrow('DB write failed');

    expect(mockRepoMethods.deletePending).toHaveBeenCalledWith('post-parent');
    expect(store).toHaveLength(0);
  });
});
