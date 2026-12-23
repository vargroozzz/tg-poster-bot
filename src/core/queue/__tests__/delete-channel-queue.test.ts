import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

interface FakeDoc {
  _id: string;
  targetChannelId: string;
  scheduledTime: Date;
  status: 'pending' | 'publishing' | 'posted' | 'failed' | 'waiting_parent';
  sameSlot: boolean;
  slotPostId?: string;
  parentPostId?: string;
  replyToMessageId?: number;
  replyToChannelId?: string;
  createdAt: Date;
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
      if ('$gt' in ops && !(val instanceof Date && ops.$gt instanceof Date && val > ops.$gt)) return false;
      if ('$lte' in ops && !(val instanceof Date && ops.$lte instanceof Date && val <= ops.$lte)) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function sortDocs(docs: FakeDoc[], spec: Record<string, number>): FakeDoc[] {
  return docs.toSorted((a, b) => {
    for (const [field, dir] of Object.entries(spec)) {
      const av = (a as unknown as Record<string, unknown>)[field];
      const bv = (b as unknown as Record<string, unknown>)[field];
      const an = av instanceof Date ? av.getTime() : Number(av ?? 0);
      const bn = bv instanceof Date ? bv.getTime() : Number(bv ?? 0);
      if (an !== bn) return dir >= 0 ? an - bn : bn - an;
    }
    return 0;
  });
}

/**
 * In-memory ScheduledPost model enforcing `slot_unique`:
 * unique (targetChannelId, scheduledTime) where `sameSlot === false`.
 */
class FakeScheduledPostModel {
  docs: FakeDoc[] = [];

  seed(docs: FakeDoc[]): void {
    this.docs = docs.map((d) => ({ ...d }));
    this.assertUniqueIndex();
  }

  byId(id: string): FakeDoc | undefined {
    return this.docs.find((d) => d._id === id);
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
      for (const k of Object.keys(rec)) delete rec[k];
      Object.assign(rec, snapshot);
      throw err;
    }
  }

  findById(id: string) {
    const found = this.docs.find((d) => d._id === id);
    return Promise.resolve(found ? { ...found } : null);
  }

  find(filter: Filter) {
    const matched = () => this.docs.filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
    return {
      sort: (spec: Record<string, number>) => Promise.resolve(sortDocs(matched(), spec)),
      then: (resolve: (v: FakeDoc[]) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(matched()).then(resolve, reject),
    };
  }

  findOne(filter: Filter) {
    const matched = () => this.docs.filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
    return {
      sort: (spec: Record<string, number>) => Promise.resolve(sortDocs(matched(), spec)[0] ?? null),
      then: (resolve: (v: FakeDoc | null) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(matched()[0] ?? null).then(resolve, reject),
    };
  }

  findOneAndDelete(filter: Filter) {
    const idx = this.docs.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) return Promise.resolve(null);
    const [removed] = this.docs.splice(idx, 1);
    return Promise.resolve({ ...removed });
  }

  updateOne(filter: Filter, update: Update) {
    const doc = this.docs.find((d) => matchesFilter(d, filter));
    if (!doc) return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
    this.applyUpdate(doc, update);
    return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
  }

  updateMany(filter: Filter, update: Update) {
    const targets = this.docs.filter((d) => matchesFilter(d, filter));
    for (const doc of targets) {
      this.applyUpdate(doc, update);
    }
    return Promise.resolve({ matchedCount: targets.length, modifiedCount: targets.length });
  }
}

const fakeModel = new FakeScheduledPostModel();

vi.mock('../../../database/models/scheduled-post.model.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../database/models/scheduled-post.model.js')>();
  return {
    ...actual,
    ScheduledPost: fakeModel,
  };
});

vi.mock('../../../utils/sleep-window.js', () => ({
  getSleepWindow: vi.fn().mockResolvedValue(null),
  skipSleepWindow: vi.fn((d: Date) => d),
}));

vi.mock('../../../utils/post-interval.js', () => ({
  getPostInterval: vi.fn().mockResolvedValue(30),
}));

const { QueueService } = await import('../queue.service.js');

const REMOVED_CHANNEL = '-100111';
const OTHER_CHANNEL = '-100222';

const t1 = new Date('2026-06-01T10:00:01Z');
const t2 = new Date('2026-06-01T10:30:01Z');
const t3 = new Date('2026-06-01T11:00:01Z');

describe('QueueService.deleteChannelQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T09:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('D3: preserves a same-slot reply and a separate-slot reply in another channel so both are still due to publish', async () => {
    fakeModel.seed([
      {
        _id: 'p1',
        targetChannelId: REMOVED_CHANNEL,
        scheduledTime: t1,
        status: 'pending',
        sameSlot: false,
        createdAt: new Date('2026-06-01T08:00:00Z'),
      },
      {
        _id: 'same-slot-other',
        targetChannelId: OTHER_CHANNEL,
        scheduledTime: t1,
        status: 'waiting_parent',
        sameSlot: true,
        slotPostId: 'p1',
        parentPostId: 'p1',
        createdAt: new Date('2026-06-01T08:01:00Z'),
      },
      {
        _id: 'separate-slot-other',
        targetChannelId: OTHER_CHANNEL,
        scheduledTime: t2,
        status: 'waiting_parent',
        sameSlot: false,
        parentPostId: 'p1',
        createdAt: new Date('2026-06-01T08:02:00Z'),
      },
    ]);

    const deleted = await new QueueService().deleteChannelQueue(REMOVED_CHANNEL);

    expect(deleted).toBe(1);
    expect(fakeModel.byId('p1')).toBeUndefined();

    // Same-slot reply in OTHER_CHANNEL is promoted to its own slot and released to pending.
    const sameSlotReply = fakeModel.byId('same-slot-other');
    expect(sameSlotReply).toMatchObject({
      status: 'pending',
      sameSlot: false,
    });
    expect(sameSlotReply?.slotPostId).toBeUndefined();
    expect(sameSlotReply?.parentPostId).toBeUndefined();
    expect(sameSlotReply?.scheduledTime.getTime()).toBeGreaterThanOrEqual(t1.getTime());

    // Separate-slot reply in OTHER_CHANNEL keeps its slot and is released to pending.
    const separateSlotReply = fakeModel.byId('separate-slot-other');
    expect(separateSlotReply).toMatchObject({
      status: 'pending',
      sameSlot: false,
      scheduledTime: t2,
    });
    expect(separateSlotReply?.parentPostId).toBeUndefined();
  });

  it('D3: preserves a reply in another channel chained under a same-slot reply in the removed channel', async () => {
    fakeModel.seed([
      {
        _id: 'p1',
        targetChannelId: REMOVED_CHANNEL,
        scheduledTime: t1,
        status: 'pending',
        sameSlot: false,
        createdAt: new Date('2026-06-01T08:00:00Z'),
      },
      {
        _id: 'r-in-removed',
        targetChannelId: REMOVED_CHANNEL,
        scheduledTime: t1,
        status: 'waiting_parent',
        sameSlot: true,
        slotPostId: 'p1',
        parentPostId: 'p1',
        createdAt: new Date('2026-06-01T08:01:00Z'),
      },
      {
        _id: 'r-in-other',
        targetChannelId: OTHER_CHANNEL,
        scheduledTime: t1,
        status: 'waiting_parent',
        sameSlot: true,
        slotPostId: 'p1',
        parentPostId: 'r-in-removed',
        createdAt: new Date('2026-06-01T08:02:00Z'),
      },
    ]);

    const deleted = await new QueueService().deleteChannelQueue(REMOVED_CHANNEL);

    expect(deleted).toBe(2);
    expect(fakeModel.byId('p1')).toBeUndefined();
    expect(fakeModel.byId('r-in-removed')).toBeUndefined();

    const survived = fakeModel.byId('r-in-other');
    expect(survived).toMatchObject({
      status: 'pending',
      sameSlot: false,
    });
    expect(survived?.slotPostId).toBeUndefined();
    expect(survived?.parentPostId).toBeUndefined();
  });

  it('deletes replies in the removed channel to posts in other channels without touching the other channel', async () => {
    fakeModel.seed([
      {
        _id: 'other-parent',
        targetChannelId: OTHER_CHANNEL,
        scheduledTime: t1,
        status: 'pending',
        sameSlot: false,
        createdAt: new Date('2026-06-01T08:00:00Z'),
      },
      {
        _id: 'reply-in-removed',
        targetChannelId: REMOVED_CHANNEL,
        scheduledTime: t2,
        status: 'waiting_parent',
        sameSlot: false,
        parentPostId: 'other-parent',
        createdAt: new Date('2026-06-01T08:01:00Z'),
      },
    ]);

    const deleted = await new QueueService().deleteChannelQueue(REMOVED_CHANNEL);

    expect(deleted).toBe(1);
    expect(fakeModel.byId('reply-in-removed')).toBeUndefined();
    expect(fakeModel.byId('other-parent')).toMatchObject({
      targetChannelId: OTHER_CHANNEL,
      status: 'pending',
    });
  });

  it('D4: does not delete a publishing post, deletes its waiting reply in the removed channel, and keeps a waiting reply in another channel', async () => {
    fakeModel.seed([
      {
        _id: 'in-flight',
        targetChannelId: REMOVED_CHANNEL,
        scheduledTime: t1,
        status: 'publishing',
        sameSlot: false,
        createdAt: new Date('2026-06-01T08:00:00Z'),
      },
      {
        _id: 'waiting-in-removed',
        targetChannelId: REMOVED_CHANNEL,
        scheduledTime: t1,
        status: 'waiting_parent',
        sameSlot: true,
        slotPostId: 'in-flight',
        parentPostId: 'in-flight',
        createdAt: new Date('2026-06-01T08:01:00Z'),
      },
      {
        _id: 'waiting-in-other',
        targetChannelId: OTHER_CHANNEL,
        scheduledTime: t2,
        status: 'waiting_parent',
        sameSlot: false,
        parentPostId: 'in-flight',
        createdAt: new Date('2026-06-01T08:02:00Z'),
      },
      {
        _id: 'queued-in-removed',
        targetChannelId: REMOVED_CHANNEL,
        scheduledTime: t3,
        status: 'pending',
        sameSlot: false,
        createdAt: new Date('2026-06-01T08:03:00Z'),
      },
    ]);

    const deleted = await new QueueService().deleteChannelQueue(REMOVED_CHANNEL);

    expect(deleted).toBe(2);
    expect(fakeModel.byId('in-flight')).toMatchObject({ status: 'publishing' });
    expect(fakeModel.byId('waiting-in-removed')).toBeUndefined();
    expect(fakeModel.byId('queued-in-removed')).toBeUndefined();
    expect(fakeModel.byId('waiting-in-other')).toMatchObject({
      status: 'waiting_parent',
      parentPostId: 'in-flight',
    });
  });
});
