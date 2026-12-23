import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GrammyError, HttpError, type Api } from 'grammy';

interface FakePost {
  _id: string;
  targetChannelId: string;
  scheduledTime: Date;
  status: 'pending' | 'publishing' | 'posted' | 'failed' | 'waiting_parent';
  publishingAt?: Date | null;
  postedAt?: Date;
  telegramScheduledMessageId?: number;
  error?: string;
  retryMetadata?: { attemptCount: number; lastAttemptAt?: Date; lastError?: string };
  sameSlot?: boolean;
  slotPostId?: string;
  parentPostId?: string;
  replyToMessageId?: number;
  replyToChannelId?: string;
  content: { type: 'text'; text: string };
  action: 'transform' | 'forward';
  originalForward: { messageId: number; chatId: number };
  createdAt: Date;
}

type Filter = Record<string, unknown>;
type Update = { $set?: Record<string, unknown>; $unset?: Record<string, unknown> };

const oid = (n: number): string => n.toString(16).padStart(24, '0');

const matches = (doc: FakePost, filter: Filter): boolean => {
  const rec = doc as unknown as Record<string, unknown>;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or') {
      if (!(cond as Filter[]).some((branch) => matches(doc, branch))) return false;
      continue;
    }
    const val = rec[key];
    if (cond === null) {
      // MongoDB matches both explicit null and missing/undefined fields on `{ field: null }`.
      if (val !== null && val !== undefined) return false;
    } else if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const ops = cond as Record<string, unknown>;
      if ('$in' in ops && !(ops.$in as unknown[]).includes(val)) return false;
      if ('$ne' in ops && val === ops.$ne) return false;
      if ('$lte' in ops && (!(val instanceof Date) || val.getTime() > (ops.$lte as Date).getTime())) return false;
      if ('$gt' in ops && (!(val instanceof Date) || val.getTime() <= (ops.$gt as Date).getTime())) return false;
      if ('$exists' in ops && (val !== undefined) !== ops.$exists) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
};

const sortDocs = (list: FakePost[], spec: Record<string, number> = {}): FakePost[] =>
  list.toSorted((a, b) => {
    for (const [field, dir] of Object.entries(spec)) {
      const av = (a as unknown as Record<string, unknown>)[field];
      const bv = (b as unknown as Record<string, unknown>)[field];
      const an = av instanceof Date ? av.getTime() : Number(av ?? 0);
      const bn = bv instanceof Date ? bv.getTime() : Number(bv ?? 0);
      if (an !== bn) return dir >= 0 ? an - bn : bn - an;
    }
    return 0;
  });

/**
 * In-memory MongoDB stand-in with synchronous atomic findOneAndUpdate / findOneAndDelete
 * and `slot_unique` partial unique index enforcement (`sameSlot === false`).
 */
class AtomicFakeStore {
  docs: FakePost[] = [];
  onFindOneAndUpdate?: (filter: Filter, update: Update) => void;
  onUpdateOne?: (filter: Filter, update: Update) => void;

  seed(docs: FakePost[]): void {
    this.docs = docs.map((d) => ({ ...d }));
    this.onFindOneAndUpdate = undefined;
    this.onUpdateOne = undefined;
    this.assertUniqueIndex();
  }

  private assertUniqueIndex(): void {
    const seen = new Map<string, string>();
    for (const d of this.docs) {
      if (d.sameSlot !== false) continue;
      const key = `${d.targetChannelId}|${d.scheduledTime.getTime()}`;
      const existing = seen.get(key);
      if (existing) {
        throw new Error(
          `E11000 duplicate key error on slot_unique: ${d._id} -> ${d.scheduledTime.toISOString()} (held by ${existing})`
        );
      }
      seen.set(key, d._id);
    }
  }

  private applyUpdate(doc: FakePost, update: Update): void {
    const rec = doc as unknown as Record<string, unknown>;
    const snapshot = { ...rec };
    if (update.$set) {
      Object.assign(rec, update.$set);
    }
    if (update.$unset) {
      for (const k of Object.keys(update.$unset)) {
        delete rec[k];
      }
    }
    try {
      this.assertUniqueIndex();
    } catch (error) {
      for (const k of Object.keys(rec)) delete rec[k];
      Object.assign(rec, snapshot);
      throw error;
    }
  }

  get(id: string): FakePost | undefined {
    return this.docs.find((d) => d._id === id);
  }

  find(filter: Filter) {
    const matched = () => this.docs.filter((d) => matches(d, filter)).map((d) => ({ ...d }));
    return {
      sort: (spec: Record<string, number>) => {
        const sorted = () => sortDocs(matched(), spec);
        return {
          limit: async (n: number) => sorted().slice(0, n),
          skip: (s: number) => ({
            limit: async (n: number) => sorted().slice(s, s + n),
          }),
          then: (resolve: (v: FakePost[]) => unknown, reject?: (e: unknown) => unknown) =>
            Promise.resolve(sorted()).then(resolve, reject),
        };
      },
      then: (resolve: (v: FakePost[]) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(matched()).then(resolve, reject),
    };
  }

  async findById(id: string): Promise<FakePost | null> {
    const found = this.docs.find((d) => d._id === id);
    return found ? { ...found } : null;
  }

  findOne(filter: Filter) {
    const matched = () => this.docs.filter((d) => matches(d, filter));
    return {
      sort: (spec: Record<string, number>) => {
        const list = sortDocs(matched(), spec);
        return Promise.resolve(list[0] ? { ...list[0] } : null);
      },
      then: (resolve: (v: FakePost | null) => unknown, reject?: (e: unknown) => unknown) => {
        const first = matched()[0];
        return Promise.resolve(first ? { ...first } : null).then(resolve, reject);
      },
    };
  }

  async findOneAndUpdate(filter: Filter, update: Update): Promise<FakePost | null> {
    this.onFindOneAndUpdate?.(filter, update);
    const doc = this.docs.find((d) => matches(d, filter));
    if (!doc) return null;
    this.applyUpdate(doc, update);
    return { ...doc };
  }

  async findOneAndDelete(filter: Filter): Promise<FakePost | null> {
    const idx = this.docs.findIndex((d) => matches(d, filter));
    if (idx < 0) return null;
    const [removed] = this.docs.splice(idx, 1);
    return { ...removed };
  }

  async updateOne(filter: Filter, update: Update): Promise<{ matchedCount: number; modifiedCount: number }> {
    this.onUpdateOne?.(filter, update);
    const doc = this.docs.find((d) => matches(d, filter));
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    this.applyUpdate(doc, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async updateMany(filter: Filter, update: Update): Promise<{ modifiedCount: number }> {
    const matched = this.docs.filter((d) => matches(d, filter));
    for (const doc of matched) {
      this.applyUpdate(doc, update);
    }
    return { modifiedCount: matched.length };
  }

  async countDocuments(filter: Filter): Promise<number> {
    return this.docs.filter((d) => matches(d, filter)).length;
  }

  async distinct(field: string, filter: Filter): Promise<unknown[]> {
    const values = new Set<unknown>();
    for (const doc of this.docs) {
      if (matches(doc, filter)) {
        const val = (doc as unknown as Record<string, unknown>)[field];
        if (val !== undefined && val !== null) values.add(val);
      }
    }
    return [...values];
  }
}

const store = new AtomicFakeStore();
const OWNER_ID = 1;
const CHANNEL_ID = '-1001111';

vi.mock('../../config/index.js', () => ({ config: { authorizedUserId: OWNER_ID, timezone: 'Europe/Kyiv' } }));
vi.mock('../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../utils/post-interval.js', () => ({
  getPostInterval: vi.fn().mockResolvedValue(30),
}));
vi.mock('../../utils/sleep-window.js', () => ({
  getSleepWindow: vi.fn().mockResolvedValue(null),
  skipSleepWindow: (d: Date) => d,
}));
vi.mock('../../database/models/posting-channel.model.js', () => ({
  PostingChannel: { findOne: vi.fn().mockResolvedValue({ channelId: CHANNEL_ID, channelTitle: 'News' }) },
}));
vi.mock('../../database/models/scheduled-post.model.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../database/models/scheduled-post.model.js')>();
  return {
    ...actual,
    ScheduledPost: {
      find: (f: Filter) => store.find(f),
      findById: (id: string) => store.findById(id),
      findOne: (f: Filter) => store.findOne(f),
      findOneAndUpdate: (f: Filter, u: Update) => store.findOneAndUpdate(f, u),
      findOneAndDelete: (f: Filter) => store.findOneAndDelete(f),
      updateOne: (f: Filter, u: Update) => store.updateOne(f, u),
      updateMany: (f: Filter, u: Update) => store.updateMany(f, u),
      countDocuments: (f: Filter) => store.countDocuments(f),
      distinct: (field: string, f: Filter) => store.distinct(field, f),
    },
  };
});

const { PostWorkerService, MAX_PUBLISH_ATTEMPTS, STALE_CLAIM_MS } = await import('../post-worker.service.js');
const { ScheduledPostRepository, PARENT_FAILED, STALE_CLAIM_ERROR } = await import(
  '../../database/repositories/scheduled-post.repository.js'
);
const { QueueRepackService } = await import('../../core/queue/queue-repack.service.js');

const runCycle = (worker: InstanceType<typeof PostWorkerService>): Promise<void> =>
  Reflect.get(worker, 'processScheduledPosts').call(worker);

const makePost = (overrides: Partial<FakePost> = {}): FakePost => ({
  _id: oid(1),
  targetChannelId: CHANNEL_ID,
  scheduledTime: new Date('2026-01-01T12:00:01Z'),
  status: 'pending',
  sameSlot: false,
  content: { type: 'text', text: 'hello' },
  action: 'transform',
  originalForward: { messageId: 1, chatId: 100 },
  createdAt: new Date('2026-01-01T11:00:00Z'),
  ...overrides,
});

describe('PostWorkerService reliability (B3)', () => {
  beforeEach(() => {
    store.seed([]);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // D1: Two overlapping workers on the same due post send it once.
  describe('D1: atomic claim prevents double publishing across overlapping workers', () => {
    it('sends a due post only once when two workers overlap on the same cycle', async () => {
      const p1 = oid(1);
      store.seed([makePost({ _id: p1 })]);

      const sendMessage = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { message_id: 42 };
      });
      const api = { sendMessage } as unknown as Api;

      const workerA = new PostWorkerService(api);
      const workerB = new PostWorkerService(api);

      await Promise.all([runCycle(workerA), runCycle(workerB)]);

      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(store.get(p1)).toMatchObject({
        status: 'posted',
        telegramScheduledMessageId: 42,
      });
      expect(store.get(p1)?.publishingAt).toBeUndefined();
    });

    it('claims same-slot replies atomically so overlapping workers never send a reply twice', async () => {
      const parentId = oid(10);
      const replyId = oid(11);
      store.seed([
        makePost({ _id: parentId, content: { type: 'text', text: 'parent' } }),
        makePost({
          _id: replyId,
          status: 'waiting_parent',
          sameSlot: true,
          slotPostId: parentId,
          parentPostId: parentId,
          content: { type: 'text', text: 'same-slot reply' },
        }),
      ]);

      let releaseReplySend!: () => void;
      const replyStarted = new Promise<void>((resolve) => {
        releaseReplySend = resolve;
      });
      let workerBRun: Promise<void> | undefined;

      const sendMessage = vi.fn(async (_chatId: string | number, text: string) => {
        if (text === 'parent') {
          return { message_id: 100 };
        }
        // Trigger worker B right while worker A is publishing the same-slot reply.
        workerBRun = runCycle(workerB);
        await new Promise((r) => setTimeout(r, 15));
        releaseReplySend();
        return { message_id: 101 };
      });
      const api = { sendMessage } as unknown as Api;
      const workerA = new PostWorkerService(api);
      const workerB = new PostWorkerService(api);

      await runCycle(workerA);
      await replyStarted;
      await workerBRun;

      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(store.get(parentId)?.status).toBe('posted');
      expect(store.get(replyId)).toMatchObject({
        status: 'posted',
        replyToMessageId: 100,
        telegramScheduledMessageId: 101,
      });
    });
  });

  // D2: Send succeeded, writing "posted" failed: retry write, never resend.
  describe('D2: markPosted write failure retries the write and never resends', () => {
    it('retries writing posted after transient DB errors without calling sendMessage again', async () => {
      const p1 = oid(20);
      const r1 = oid(21);
      store.seed([
        makePost({ _id: p1 }),
        makePost({
          _id: r1,
          status: 'waiting_parent',
          sameSlot: false,
          parentPostId: p1,
          scheduledTime: new Date('2026-01-02T12:00:01Z'),
        }),
      ]);

      let postedWrites = 0;
      store.onFindOneAndUpdate = (_filter, update) => {
        if (update.$set?.status === 'posted') {
          postedWrites += 1;
          if (postedWrites <= 2) {
            throw new Error('MongoNetworkError: primary stepped down');
          }
        }
      };

      const sendMessage = vi.fn().mockResolvedValue({ message_id: 55 });
      const worker = new PostWorkerService({ sendMessage } as unknown as Api, {
        markPostedRetryDelaysMs: [1, 1, 1],
      });

      await runCycle(worker);

      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(postedWrites).toBe(3);
      expect(store.get(p1)).toMatchObject({
        status: 'posted',
        telegramScheduledMessageId: 55,
      });
      expect(store.get(r1)).toMatchObject({
        status: 'pending',
        replyToMessageId: 55,
        replyToChannelId: CHANNEL_ID,
      });
    });

    it('leaves the post claimed (never pending) when every posted-write retry fails, so the next cycle does not resend', async () => {
      const p1 = oid(22);
      store.seed([makePost({ _id: p1 })]);

      let postedWrites = 0;
      store.onFindOneAndUpdate = (_filter, update) => {
        if (update.$set?.status === 'posted') {
          postedWrites += 1;
          throw new Error('MongoServerSelectionError: connection lost');
        }
      };

      const sendMessage = vi.fn().mockResolvedValue({ message_id: 77 });
      const worker = new PostWorkerService({ sendMessage } as unknown as Api, {
        markPostedRetryDelaysMs: [1, 1],
      });

      await runCycle(worker);

      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(postedWrites).toBe(3);
      expect(store.get(p1)?.status).toBe('publishing');

      // Even after DB recovers, a subsequent cycle within the stale window must NOT resend it.
      store.onFindOneAndUpdate = undefined;
      await runCycle(worker);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(store.get(p1)?.status).toBe('publishing');
    });
  });

  // D3: Shutdown during a send waits for it, bounded by the shutdown timeout.
  describe('D3: graceful shutdown waits for in-flight send within the time limit', () => {
    it('waits for an in-flight send to finish and persist posted before stop() resolves true', async () => {
      const p1 = oid(30);
      const r1 = oid(31);
      store.seed([
        makePost({ _id: p1 }),
        makePost({
          _id: r1,
          status: 'waiting_parent',
          sameSlot: true,
          slotPostId: p1,
          parentPostId: p1,
          content: { type: 'text', text: 'same-slot reply' },
        }),
      ]);

      let finishSend!: (res: { message_id: number }) => void;
      let sendStarted!: () => void;
      const sendIsInFlight = new Promise<void>((resolve) => {
        sendStarted = resolve;
      });

      const sendMessage = vi.fn(
        () =>
          new Promise<{ message_id: number }>((resolve) => {
            sendStarted();
            finishSend = resolve;
          })
      );

      const worker = new PostWorkerService({ sendMessage } as unknown as Api);
      const cyclePromise = runCycle(worker);
      await sendIsInFlight;

      let stopResolved = false;
      const stopPromise = worker.stop(5000).then((drained) => {
        stopResolved = true;
        return drained;
      });

      // While send is still in flight, stop() has not resolved yet.
      await new Promise((r) => setTimeout(r, 20));
      expect(stopResolved).toBe(false);

      // Complete the Telegram send; stop() should now drain cleanly.
      finishSend({ message_id: 88 });
      const drained = await stopPromise;
      await cyclePromise;

      expect(drained).toBe(true);
      expect(store.get(p1)).toMatchObject({ status: 'posted', telegramScheduledMessageId: 88 });
      // Separated/same-slot reply is unblocked to pending, but not claimed/sent during shutdown.
      expect(store.get(r1)).toMatchObject({ status: 'pending', replyToMessageId: 88 });
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });

    it('resolves false past the timeout if a send hangs, leaving the post claimed so it is never resent', async () => {
      const p1 = oid(32);
      store.seed([makePost({ _id: p1 })]);

      let sendStarted!: () => void;
      const sendIsInFlight = new Promise<void>((resolve) => {
        sendStarted = resolve;
      });
      const sendMessage = vi.fn(
        () =>
          new Promise<{ message_id: number }>(() => {
            sendStarted();
          })
      );

      const worker = new PostWorkerService({ sendMessage } as unknown as Api);
      void runCycle(worker);
      await sendIsInFlight;

      const drained = await worker.stop(30);

      expect(drained).toBe(false);
      expect(store.get(p1)?.status).toBe('publishing');
    });
  });

  // D4: Stale claim vs fresh claim held by a live peer.
  describe('D4: stale claims are reported in /failed and not resent; fresh claims are left alone', () => {
    it('moves a stale publishing claim to failed, fails its replies, lists it in /failed, notifies owner, and never resends', async () => {
      const now = new Date('2026-06-01T12:10:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      const staleId = oid(40);
      const replyId = oid(41);
      store.seed([
        makePost({
          _id: staleId,
          status: 'publishing',
          sameSlot: false,
          publishingAt: new Date(now.getTime() - STALE_CLAIM_MS - 1000),
          scheduledTime: new Date('2026-06-01T12:00:01Z'),
        }),
        makePost({
          _id: replyId,
          status: 'waiting_parent',
          sameSlot: false,
          parentPostId: staleId,
          scheduledTime: new Date('2026-06-01T12:30:01Z'),
        }),
      ]);

      const sendMessage = vi.fn().mockResolvedValue({ message_id: 999 });
      const worker = new PostWorkerService({ sendMessage } as unknown as Api);

      await runCycle(worker);

      // Channel send never happened; only the owner alert was sent.
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(
        OWNER_ID,
        expect.stringMatching(/may or may not have gone out[\s\S]*1 reply waiting on it failed too[\s\S]*\/failed/)
      );

      // Post is failed with freed slot; reply is failed with PARENT_FAILED and freed slot.
      expect(store.get(staleId)).toMatchObject({ status: 'failed', error: STALE_CLAIM_ERROR });
      expect(store.get(staleId)?.publishingAt).toBeUndefined();
      expect(store.get(staleId)?.sameSlot).toBeUndefined();
      expect(store.get(replyId)).toMatchObject({ status: 'failed', error: PARENT_FAILED });
      expect(store.get(replyId)?.sameSlot).toBeUndefined();

      // /failed lists the stale post and hides its child reply (which comes back on requeue).
      const failed = await new ScheduledPostRepository().findFailed();
      expect(failed.map((p) => p._id)).toEqual([staleId]);
    });

    it('notifies only once when two workers sweep the same stale claim concurrently', async () => {
      const now = new Date('2026-06-01T12:10:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      const staleId = oid(42);
      store.seed([
        makePost({
          _id: staleId,
          status: 'publishing',
          publishingAt: new Date(now.getTime() - STALE_CLAIM_MS - 1000),
        }),
      ]);

      const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });
      const api = { sendMessage } as unknown as Api;
      await Promise.all([runCycle(new PostWorkerService(api)), runCycle(new PostWorkerService(api))]);

      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(store.get(staleId)?.status).toBe('failed');
    });

    it('leaves a fresh publishing claim held by another live instance alone', async () => {
      const now = new Date('2026-06-01T12:01:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      const freshId = oid(43);
      const childId = oid(44);
      const claimedAt = new Date(now.getTime() - 30_000); // 30s old, within deploy overlap
      store.seed([
        makePost({
          _id: freshId,
          status: 'publishing',
          sameSlot: false,
          publishingAt: claimedAt,
          scheduledTime: new Date('2026-06-01T12:00:01Z'),
        }),
        makePost({
          _id: childId,
          status: 'waiting_parent',
          sameSlot: true,
          slotPostId: freshId,
          parentPostId: freshId,
          scheduledTime: new Date('2026-06-01T12:00:01Z'),
        }),
      ]);

      const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });
      const worker = new PostWorkerService({ sendMessage } as unknown as Api);

      await runCycle(worker);

      expect(sendMessage).not.toHaveBeenCalled();
      expect(store.get(freshId)).toMatchObject({ status: 'publishing', publishingAt: claimedAt, sameSlot: false });
      expect(store.get(childId)?.status).toBe('waiting_parent');
    });

    it('does not fail requeued replies or double-notify if a stalled send rejects after stale-claim sweep', async () => {
      const postId = oid(45);
      const replyId = oid(46);
      store.seed([
        makePost({ _id: postId, scheduledTime: new Date('2026-06-01T12:00:01Z') }),
        makePost({
          _id: replyId,
          status: 'waiting_parent',
          sameSlot: false,
          parentPostId: postId,
          scheduledTime: new Date('2026-06-01T12:30:01Z'),
        }),
      ]);

      let rejectStalledSend!: (err: Error) => void;
      let sendStarted!: () => void;
      const started = new Promise<void>((r) => {
        sendStarted = r;
      });
      const sendMessage = vi.fn((chatId: number | string) => {
        if (chatId === OWNER_ID) return Promise.resolve({ message_id: 9 });
        sendStarted();
        return new Promise<{ message_id: number }>((_resolve, reject) => {
          rejectStalledSend = reject;
        });
      });

      const worker = new PostWorkerService({ sendMessage } as unknown as Api);
      const cyclePromise = runCycle(worker);
      await started;

      // Simulate peer sweeping the stale claim and the owner requeueing the post while Worker A is still hung.
      const post = store.get(postId);
      if (post) {
        post.status = 'pending';
        delete post.publishingAt;
      }

      // Now Worker A's stalled send finally rejects with a permanent error.
      rejectStalledSend(
        new GrammyError('Call failed', { ok: false, error_code: 400, description: 'Bad Request' }, 'sendMessage', {})
      );
      await cyclePromise;

      // Because Worker A lost the publishing claim, it must not fail the requeued post, its reply, or notify.
      expect(store.get(postId)?.status).toBe('pending');
      expect(store.get(replyId)?.status).toBe('waiting_parent');
      expect(sendMessage.mock.calls.filter(([chatId]) => chatId === OWNER_ID)).toHaveLength(0);
    });
  });

  // D5: Crash after parent marked posted leaves replies in waiting_parent -> repaired.
  describe('D5: stuck replies whose parent is already posted are released after a crash', () => {
    it('releases separated replies and publishes due same-slot replies in creation order', async () => {
      const now = new Date('2026-06-01T12:05:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      const parentId = oid(50);
      const reply1Id = oid(51);
      const reply2Id = oid(52);
      const laterId = oid(53);
      store.seed([
        makePost({
          _id: parentId,
          status: 'posted',
          postedAt: new Date('2026-06-01T12:00:02Z'),
          telegramScheduledMessageId: 500,
          scheduledTime: new Date('2026-06-01T12:00:01Z'),
        }),
        makePost({
          _id: reply2Id,
          status: 'waiting_parent',
          sameSlot: true,
          slotPostId: parentId,
          parentPostId: parentId,
          scheduledTime: new Date('2026-06-01T12:00:01Z'),
          createdAt: new Date('2026-06-01T11:02:00Z'),
          content: { type: 'text', text: 'second reply' },
        }),
        makePost({
          _id: reply1Id,
          status: 'waiting_parent',
          sameSlot: true,
          slotPostId: parentId,
          parentPostId: parentId,
          scheduledTime: new Date('2026-06-01T12:00:01Z'),
          createdAt: new Date('2026-06-01T11:01:00Z'),
          content: { type: 'text', text: 'first reply' },
        }),
        makePost({
          _id: laterId,
          status: 'waiting_parent',
          sameSlot: false,
          parentPostId: parentId,
          scheduledTime: new Date('2026-06-01T12:30:01Z'),
          content: { type: 'text', text: 'later' },
        }),
      ]);

      const sentOrder: string[] = [];
      let nextMsgId = 501;
      const sendMessage = vi.fn(async (_chatId: string | number, text: string) => {
        sentOrder.push(text);
        return { message_id: nextMsgId++ };
      });
      const worker = new PostWorkerService({ sendMessage } as unknown as Api);

      await runCycle(worker);

      // Both due same-slot replies were unblocked and published in createdAt order as replies to 500.
      expect(sentOrder).toEqual(['first reply', 'second reply']);
      expect(sendMessage).toHaveBeenNthCalledWith(
        1,
        CHANNEL_ID,
        'first reply',
        expect.objectContaining({
          reply_parameters: { chat_id: -1001111, message_id: 500 },
        })
      );
      expect(store.get(reply1Id)?.status).toBe('posted');
      expect(store.get(reply2Id)?.status).toBe('posted');

      // Future separated reply was unblocked to pending with the parent's message link.
      expect(store.get(laterId)).toMatchObject({
        status: 'pending',
        replyToMessageId: 500,
        replyToChannelId: CHANNEL_ID,
      });
    });

    it('settles replies stuck waiting on a failed parent and ignores malformed parentPostIds', async () => {
      const failedParentId = oid(54);
      const stuckReplyId = oid(55);
      const corruptReplyId = oid(56);
      store.seed([
        makePost({
          _id: failedParentId,
          status: 'failed',
          sameSlot: undefined,
          error: 'send failed',
        }),
        makePost({
          _id: stuckReplyId,
          status: 'waiting_parent',
          sameSlot: false,
          parentPostId: failedParentId,
          scheduledTime: new Date('2026-06-01T12:30:01Z'),
        }),
        makePost({
          _id: corruptReplyId,
          status: 'waiting_parent',
          sameSlot: false,
          parentPostId: 'not-a-valid-object-id',
          scheduledTime: new Date('2026-06-01T13:00:01Z'),
        }),
      ]);

      const repaired = await new ScheduledPostRepository().repairStuckWaitingReplies();

      expect(repaired).toBe(1);
      expect(store.get(stuckReplyId)).toMatchObject({ status: 'failed', error: PARENT_FAILED });
      expect(store.get(stuckReplyId)?.sameSlot).toBeUndefined();
      // Invalid parentPostId did not throw or poison the repair of valid parents.
      expect(store.get(corruptReplyId)?.status).toBe('waiting_parent');
    });
  });

  // D6 + status guards: transient retry and publishing status protection.
  describe('D6: transient retry and status query guards for publishing posts', () => {
    it('releases the claim on transient errors and publishes on a later cycle', async () => {
      const p1 = oid(60);
      store.seed([makePost({ _id: p1 })]);

      const transient = new HttpError("Network request for 'sendMessage' failed!", new Error('ECONNRESET'));
      const sendMessage = vi.fn().mockRejectedValueOnce(transient).mockResolvedValueOnce({ message_id: 300 });
      const worker = new PostWorkerService({ sendMessage } as unknown as Api);

      // Cycle 1: transient failure -> claim released back to pending with attemptCount 1.
      await runCycle(worker);
      expect(store.get(p1)).toMatchObject({
        status: 'pending',
        retryMetadata: expect.objectContaining({ attemptCount: 1 }),
      });
      expect(store.get(p1)?.publishingAt).toBeUndefined();

      // Cycle 2: succeeds -> posted.
      await runCycle(worker);
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(store.get(p1)).toMatchObject({ status: 'posted', telegramScheduledMessageId: 300 });
    });

    it('fails the post, persists final retryMetadata, and frees its slot after MAX_PUBLISH_ATTEMPTS', async () => {
      const p1 = oid(61);
      store.seed([
        makePost({
          _id: p1,
          retryMetadata: { attemptCount: MAX_PUBLISH_ATTEMPTS - 1 },
        }),
      ]);

      const rateLimited = new GrammyError(
        'Call failed',
        { ok: false, error_code: 429, description: 'Too Many Requests' },
        'sendMessage',
        {}
      );
      const sendMessage = vi.fn(async (chatId: number | string) => {
        if (chatId !== OWNER_ID) throw rateLimited;
        return { message_id: 9 };
      });
      const worker = new PostWorkerService({ sendMessage } as unknown as Api);

      await runCycle(worker);

      expect(store.get(p1)).toMatchObject({
        status: 'failed',
        retryMetadata: expect.objectContaining({ attemptCount: MAX_PUBLISH_ATTEMPTS }),
      });
      expect(store.get(p1)?.publishingAt).toBeUndefined();
      expect(store.get(p1)?.sameSlot).toBeUndefined();
    });

    it('prevents editing, deleting, listing, shifting, or repacking a post in publishing status without E11000', async () => {
      const now = new Date('2026-06-01T11:50:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      const deletedSlot = new Date('2026-06-01T11:30:01Z');
      const pubSlot = new Date('2026-06-01T12:00:01Z');
      const nextSlot = new Date('2026-06-01T12:30:01Z');
      const pubId = oid(70);
      const pubReplyId = oid(71);
      const nextId = oid(72);

      store.seed([
        makePost({
          _id: pubId,
          status: 'publishing',
          sameSlot: false,
          scheduledTime: pubSlot,
          publishingAt: new Date('2026-06-01T11:49:50Z'),
        }),
        makePost({
          _id: pubReplyId,
          status: 'waiting_parent',
          sameSlot: true,
          slotPostId: pubId,
          parentPostId: pubId,
          scheduledTime: pubSlot,
        }),
        makePost({
          _id: nextId,
          status: 'pending',
          sameSlot: false,
          scheduledTime: nextSlot,
        }),
      ]);

      const repo = new ScheduledPostRepository();

      expect(await repo.deletePending(pubId)).toBe(false);
      expect(
        await repo.updatePost(pubId, {
          content: { type: 'text', text: 'edited' },
          action: 'transform',
          rawContent: { type: 'text', text: 'edited' },
        })
      ).toBeNull();
      expect(await repo.moveSlot(pubId, new Date('2026-06-01T13:00:01Z'))).toBe(false);
      expect(store.get(pubId)?.scheduledTime).toEqual(pubSlot);
      expect(store.get(pubReplyId)?.scheduledTime).toEqual(pubSlot);

      // shiftPostsEarlier after a deleted earlier slot must NOT collide with pubId's held slot.
      await repo.shiftPostsEarlier(CHANNEL_ID, deletedSlot);
      expect(store.get(pubId)?.scheduledTime).toEqual(pubSlot);
      expect(store.get(pubReplyId)?.scheduledTime).toEqual(pubSlot);
      expect(store.get(nextId)?.scheduledTime).toEqual(nextSlot);

      expect((await repo.findSlotHoldersByChannel(CHANNEL_ID)).map((p) => p._id)).toEqual([nextId]);
      expect((await repo.findPendingByChannelPaginated(CHANNEL_ID, 1)).map((p) => p._id)).toEqual([pubReplyId, nextId]);
      expect(await repo.countPendingByChannel(CHANNEL_ID)).toBe(2);
      expect(await repo.findFailed()).toEqual([]);
    });

    it('avoids E11000 in repackChannel if a post transitions to publishing mid-repack', async () => {
      // Kyiv = UTC+3 in June; 11:50 UTC = 14:50 Kyiv -> next 30-min slot is 15:00:01 Kyiv = 12:00:01 UTC.
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-01T11:50:00Z'));

      const p0 = oid(80);
      const p1 = oid(81);
      const p2 = oid(82);
      store.seed([
        makePost({ _id: p0, scheduledTime: new Date('2026-06-01T11:30:01Z') }),
        makePost({ _id: p1, scheduledTime: new Date('2026-06-01T12:00:01Z') }),
        makePost({ _id: p2, scheduledTime: new Date('2026-06-01T12:30:01Z') }),
      ]);

      // Simulate worker claiming p1 right before repack tries to move p1 from 12:00 -> 12:30.
      store.onUpdateOne = (filter) => {
        if (filter._id === p1) {
          const doc = store.get(p1);
          if (doc) doc.status = 'publishing';
        }
      };

      const repack = new QueueRepackService();
      await expect(repack.repackChannel(CHANNEL_ID)).resolves.toBe(1);

      // p2 moved to 13:00:01; p1 stayed at 12:00:01 (publishing); p0 did not collide onto 12:00:01.
      expect(store.get(p2)?.scheduledTime).toEqual(new Date('2026-06-01T13:00:01Z'));
      expect(store.get(p1)?.scheduledTime).toEqual(new Date('2026-06-01T12:00:01Z'));
      expect(store.get(p0)?.scheduledTime).toEqual(new Date('2026-06-01T11:30:01Z'));
    });
  });
});
