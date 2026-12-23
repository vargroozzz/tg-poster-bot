import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

interface FakeDoc {
  _id: string;
  targetChannelId: string;
  scheduledTime: Date;
  status: 'pending' | 'posted' | 'failed' | 'waiting_parent';
  sameSlot?: boolean;
  slotPostId?: string;
  parentPostId?: string;
  error?: string;
  retryMetadata?: unknown;
}

type Filter = Record<string, unknown>;
type Update = { $set?: Record<string, unknown>; $unset?: Record<string, unknown> };

function matchesFilter(doc: FakeDoc, filter: Filter): boolean {
  const rec = doc as unknown as Record<string, unknown>;
  for (const [key, cond] of Object.entries(filter)) {
    const val = rec[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const ops = cond as Record<string, unknown>;
      if ('$in' in ops && !(ops.$in as unknown[]).includes(val)) return false;
      if ('$ne' in ops && val === ops.$ne) return false;
      if ('$exists' in ops && (key in rec) !== ops.$exists) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

/**
 * In-memory stand-in for the ScheduledPost Mongoose model that enforces
 * `slot_unique`: unique (targetChannelId, scheduledTime) where `sameSlot === false`,
 * regardless of `status`.
 */
class FakeScheduledPostModel {
  docs: FakeDoc[] = [];

  seed(docs: FakeDoc[]): void {
    this.docs = docs.map((d) => ({ ...d }));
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

  private applyUpdate(doc: FakeDoc, update: Update): void {
    const rec = doc as unknown as Record<string, unknown>;
    const snapshot = { ...rec };
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        rec[k] = v;
      }
    }
    if (update.$unset) {
      for (const k of Object.keys(update.$unset)) {
        delete rec[k];
      }
    }
    try {
      this.assertUniqueIndex();
    } catch (err) {
      // Roll back the document on unique index violation, as MongoDB does.
      for (const k of Object.keys(rec)) delete rec[k];
      Object.assign(rec, snapshot);
      throw err;
    }
  }

  find(filter: Filter) {
    const matched = () => this.docs.filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
    const result = {
      sort: (spec: Record<string, number>) => {
        const list = matched().sort((a, b) => {
          for (const [field, dir] of Object.entries(spec)) {
            const av = (a as unknown as Record<string, unknown>)[field];
            const bv = (b as unknown as Record<string, unknown>)[field];
            const an = av instanceof Date ? av.getTime() : Number(av ?? 0);
            const bn = bv instanceof Date ? bv.getTime() : Number(bv ?? 0);
            if (an !== bn) return dir >= 0 ? an - bn : bn - an;
          }
          return 0;
        });
        return Promise.resolve(list);
      },
      then: (resolve: (v: FakeDoc[]) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(matched()).then(resolve, reject),
    };
    return result;
  }

  findOne(filter: Filter) {
    const matched = () => this.docs.filter((d) => matchesFilter(d, filter));
    return {
      sort: (spec: Record<string, number>) => {
        const list = matched().sort((a, b) => {
          for (const [field, dir] of Object.entries(spec)) {
            const av = (a as unknown as Record<string, unknown>)[field];
            const bv = (b as unknown as Record<string, unknown>)[field];
            const an = av instanceof Date ? av.getTime() : Number(av ?? 0);
            const bn = bv instanceof Date ? bv.getTime() : Number(bv ?? 0);
            if (an !== bn) return dir >= 0 ? an - bn : bn - an;
          }
          return 0;
        });
        return Promise.resolve(list[0] ? { ...list[0] } : null);
      },
      then: (resolve: (v: FakeDoc | null) => unknown, reject?: (e: unknown) => unknown) => {
        const first = matched()[0];
        return Promise.resolve(first ? { ...first } : null).then(resolve, reject);
      },
    };
  }

  async findOneAndUpdate(filter: Filter, update: Update): Promise<FakeDoc | null> {
    const doc = this.docs.find((d) => matchesFilter(d, filter));
    if (!doc) return null;
    this.applyUpdate(doc, update);
    return { ...doc };
  }

  async updateOne(filter: Filter, update: Update): Promise<{ modifiedCount: number }> {
    const doc = this.docs.find((d) => matchesFilter(d, filter));
    if (!doc) return { modifiedCount: 0 };
    this.applyUpdate(doc, update);
    return { modifiedCount: 1 };
  }

  async updateMany(filter: Filter, update: Update): Promise<{ modifiedCount: number }> {
    const targets = this.docs.filter((d) => matchesFilter(d, filter));
    for (const doc of targets) {
      this.applyUpdate(doc, update);
    }
    return { modifiedCount: targets.length };
  }
}

let fakeModel: FakeScheduledPostModel;
const getPostIntervalMock = vi.fn();
const getSleepWindowMock = vi.fn();

vi.mock('../../../config/index.js', () => ({
  config: { timezone: 'Europe/Kyiv' },
}));

vi.mock('../../../utils/post-interval.js', () => ({
  getPostInterval: (...args: unknown[]) => getPostIntervalMock(...args),
}));

vi.mock('../../../utils/sleep-window.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/sleep-window.js')>();
  return {
    ...actual,
    getSleepWindow: (...args: unknown[]) => getSleepWindowMock(...args),
  };
});

vi.mock('../../../database/models/scheduled-post.model.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../database/models/scheduled-post.model.js')>();
  const ScheduledPostProxy = {
    find: (filter: Filter) => fakeModel.find(filter),
    findOne: (filter: Filter) => fakeModel.findOne(filter),
    findOneAndUpdate: (filter: Filter, update: Update) => fakeModel.findOneAndUpdate(filter, update),
    updateOne: (filter: Filter, update: Update) => fakeModel.updateOne(filter, update),
    updateMany: (filter: Filter, update: Update) => fakeModel.updateMany(filter, update),
  };
  return {
    ...actual,
    ScheduledPost: ScheduledPostProxy,
  };
});

const { ScheduledPostRepository, PARENT_FAILED } = await import(
  '../../../database/repositories/scheduled-post.repository.js'
);
const { QueueRepackService } = await import('../queue-repack.service.js');

// 2026-01-15, Kyiv = UTC+2 in January
function kyivDate(timeStr: string): Date {
  const [h, m, s] = timeStr.split(':').map(Number);
  return new Date(Date.UTC(2026, 0, 15, h - 2, m, s));
}

const CHANNEL_ID = '-1001234567890';

describe('Repack and requeue with failed waiting replies', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(kyivDate('04:50:00'));
    fakeModel = new FakeScheduledPostModel();
    getPostIntervalMock.mockReset();
    getSleepWindowMock.mockReset();
    getSleepWindowMock.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('repacks onto a slot previously held by a failed waiting reply, then requeues the parent without conflict', async () => {
    // p0 failed at 04:30; r1 is a separated waiting reply to p0 at 06:00;
    // r0 is a same-slot reply to p0; r2 is a same-slot reply to r1.
    // p1 (05:00) and p2 (05:30) are pending.
    fakeModel.seed([
      { _id: 'p0', targetChannelId: CHANNEL_ID, scheduledTime: kyivDate('04:30:01'), status: 'failed', sameSlot: false, error: 'send failed' },
      { _id: 'r0', targetChannelId: CHANNEL_ID, scheduledTime: kyivDate('04:30:01'), status: 'waiting_parent', sameSlot: true, slotPostId: 'p0', parentPostId: 'p0' },
      { _id: 'p1', targetChannelId: CHANNEL_ID, scheduledTime: kyivDate('05:00:01'), status: 'pending', sameSlot: false },
      { _id: 'p2', targetChannelId: CHANNEL_ID, scheduledTime: kyivDate('05:30:01'), status: 'pending', sameSlot: false },
      { _id: 'r1', targetChannelId: CHANNEL_ID, scheduledTime: kyivDate('06:00:01'), status: 'waiting_parent', sameSlot: false, parentPostId: 'p0' },
      { _id: 'r2', targetChannelId: CHANNEL_ID, scheduledTime: kyivDate('06:00:01'), status: 'waiting_parent', sameSlot: true, slotPostId: 'r1', parentPostId: 'r1' },
    ]);
    getPostIntervalMock.mockResolvedValue(60);

    const repo = new ScheduledPostRepository();
    const repackService = new QueueRepackService();

    // 1. Parent failure cascades to waiting replies.
    const failedCount = await repo.failWaitingReplies('p0', PARENT_FAILED);
    expect(failedCount).toBe(3);

    // 2. Repack to 60-min intervals moves p2 from 05:30 onto 06:00 (r1's former slot).
    const repackedCount = await repackService.repackChannel(CHANNEL_ID);
    expect(repackedCount).toBe(2);
    expect(fakeModel.docs.find((d) => d._id === 'p1')?.scheduledTime).toEqual(kyivDate('05:00:01'));
    expect(fakeModel.docs.find((d) => d._id === 'p2')?.scheduledTime).toEqual(kyivDate('06:00:01'));

    // 3. Requeueing p0 afterwards allocates free slots for p0 and r1 without colliding with p2 at 06:00.
    const newParentSlot = await repo.requeueIfFailed('p0');
    expect(newParentSlot).toEqual(kyivDate('07:00:01'));

    const p0 = fakeModel.docs.find((d) => d._id === 'p0');
    const r0 = fakeModel.docs.find((d) => d._id === 'r0');
    const r1 = fakeModel.docs.find((d) => d._id === 'r1');
    const r2 = fakeModel.docs.find((d) => d._id === 'r2');

    expect(p0).toMatchObject({ status: 'pending', sameSlot: false, scheduledTime: kyivDate('07:00:01') });
    expect(r0).toMatchObject({ status: 'waiting_parent', sameSlot: true, scheduledTime: kyivDate('07:00:01') });
    expect(r1).toMatchObject({ status: 'waiting_parent', sameSlot: false, scheduledTime: kyivDate('08:00:01') });
    expect(r2).toMatchObject({ status: 'waiting_parent', sameSlot: true, scheduledTime: kyivDate('08:00:01') });
    expect(r1?.error).toBeUndefined();
    expect(r2?.error).toBeUndefined();
  });

  it('allows requeueIfFailed to take the former slot of its own failed waiting reply when no other post is queued', async () => {
    // p0 failed at 04:30; r1 is a separated waiting reply at 05:00 (the next available slot after 04:50).
    fakeModel.seed([
      { _id: 'p0', targetChannelId: CHANNEL_ID, scheduledTime: kyivDate('04:30:01'), status: 'failed', sameSlot: false, error: 'send failed' },
      { _id: 'r1', targetChannelId: CHANNEL_ID, scheduledTime: kyivDate('05:00:01'), status: 'waiting_parent', sameSlot: false, parentPostId: 'p0' },
    ]);
    getPostIntervalMock.mockResolvedValue(30);

    const repo = new ScheduledPostRepository();
    await repo.failWaitingReplies('p0', PARENT_FAILED);

    // findNextAvailableSlot returns 05:00:01 for p0 (previously held by r1), then 05:30:01 for r1.
    const newParentSlot = await repo.requeueIfFailed('p0');
    expect(newParentSlot).toEqual(kyivDate('05:00:01'));
    expect(fakeModel.docs.find((d) => d._id === 'p0')).toMatchObject({
      status: 'pending',
      sameSlot: false,
      scheduledTime: kyivDate('05:00:01'),
    });
    expect(fakeModel.docs.find((d) => d._id === 'r1')).toMatchObject({
      status: 'waiting_parent',
      sameSlot: false,
      scheduledTime: kyivDate('05:30:01'),
    });
  });
});
