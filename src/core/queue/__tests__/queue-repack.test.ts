import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SleepWindow } from '../../../utils/sleep-window.js';

interface FakeSlotHolder {
  _id: string;
  targetChannelId: string;
  scheduledTime: Date;
  sameSlot: false;
}

interface FakeSameSlotReply {
  _id: string;
  slotPostId: string;
  scheduledTime: Date;
  sameSlot: true;
}

class RefusingFakePostRepository {
  holders: FakeSlotHolder[] = [];
  sameSlotReplies: FakeSameSlotReply[] = [];
  moveCalls: Array<{ slotPostId: string; scheduledTime: Date }> = [];

  seed(
    channelId: string,
    times: Date[],
    replies: Array<{ parentIndex: number; id?: string }> = []
  ): void {
    this.holders = times.map((scheduledTime, idx) => ({
      _id: `p${idx}`,
      targetChannelId: channelId,
      scheduledTime,
      sameSlot: false,
    }));
    this.sameSlotReplies = replies.map((r, idx) => ({
      _id: r.id ?? `r${idx}`,
      slotPostId: `p${r.parentIndex}`,
      scheduledTime: times[r.parentIndex],
      sameSlot: true,
    }));
    this.moveCalls = [];
  }

  async findSlotHoldersByChannel(channelId: string): Promise<FakeSlotHolder[]> {
    return this.holders
      .filter((h) => h.targetChannelId === channelId)
      .sort((a, b) => a.scheduledTime.getTime() - b.scheduledTime.getTime())
      .map((h) => ({ ...h }));
  }

  async moveSlot(slotPostId: string, scheduledTime: Date): Promise<boolean> {
    this.moveCalls.push({ slotPostId, scheduledTime });
    const target = this.holders.find((h) => h._id === slotPostId);
    if (!target) {
      throw new Error(`Post ${slotPostId} not found`);
    }
    const conflict = this.holders.find(
      (h) =>
        h._id !== slotPostId &&
        h.targetChannelId === target.targetChannelId &&
        h.scheduledTime.getTime() === scheduledTime.getTime()
    );
    if (conflict) {
      throw new Error(
        `E11000 duplicate key error on slot_unique: ${slotPostId} -> ${scheduledTime.toISOString()} (held by ${conflict._id})`
      );
    }
    target.scheduledTime = scheduledTime;
    for (const reply of this.sameSlotReplies) {
      if (reply.slotPostId === slotPostId) {
        reply.scheduledTime = scheduledTime;
      }
    }
    return true;
  }
}

let fakeRepo: RefusingFakePostRepository;
const getPostIntervalMock = vi.fn();
const getSleepWindowMock = vi.fn();

vi.mock('../../../database/repositories/scheduled-post.repository.js', () => ({
  ScheduledPostRepository: class {
    findSlotHoldersByChannel(channelId: string) {
      return fakeRepo.findSlotHoldersByChannel(channelId);
    }
    moveSlot(slotPostId: string, scheduledTime: Date) {
      return fakeRepo.moveSlot(slotPostId, scheduledTime);
    }
  },
}));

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

const { computeRepackSlots, QueueRepackService } = await import('../queue-repack.service.js');

// 2026-01-15, Kyiv = UTC+2 in January
function kyivDate(timeStr: string): Date {
  const [h, m, s] = timeStr.split(':').map(Number);
  return new Date(Date.UTC(2026, 0, 15, h - 2, m, s));
}

const CHANNEL_ID = '-1001234567890';

describe('computeRepackSlots', () => {
  it('returns empty array for count 0', () => {
    expect(computeRepackSlots(0, kyivDate('14:00:01'), 15, null)).toEqual([]);
  });

  it('returns single-element array for count 1', () => {
    expect(computeRepackSlots(1, kyivDate('14:00:01'), 15, null)).toEqual([
      kyivDate('14:00:01'),
    ]);
  });

  it('builds consecutive 15-min slots without sleep window', () => {
    const result = computeRepackSlots(3, kyivDate('14:00:01'), 15, null);
    expect(result).toEqual([
      kyivDate('14:00:01'),
      kyivDate('14:15:01'),
      kyivDate('14:30:01'),
    ]);
  });

  it('builds consecutive 30-min slots without sleep window', () => {
    const result = computeRepackSlots(3, kyivDate('14:00:01'), 30, null);
    expect(result).toEqual([
      kyivDate('14:00:01'),
      kyivDate('14:30:01'),
      kyivDate('15:00:01'),
    ]);
  });

  it('skips sleep window between slots', () => {
    // sleep window: 01:00–09:00 Kyiv (exclusive boundaries)
    // 00:30:01 + 30min = 01:00:01 — boundary, not inside → kept
    // 01:00:01 + 30min = 01:30:01 — inside (1,9) → skipped to 09:00:01
    const sleepWindow: SleepWindow = { startHour: 1, endHour: 9 };
    const result = computeRepackSlots(3, kyivDate('00:30:01'), 30, sleepWindow);
    expect(result).toEqual([
      kyivDate('00:30:01'),
      kyivDate('01:00:01'),
      kyivDate('09:00:01'),
    ]);
  });
});

describe('QueueRepackService.repackChannel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(kyivDate('04:50:00'));
    fakeRepo = new RefusingFakePostRepository();
    getPostIntervalMock.mockReset();
    getSleepWindowMock.mockReset();
    getSleepWindowMock.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns 0 and makes no moves when the queue is empty', async () => {
    getPostIntervalMock.mockResolvedValue(30);

    const count = await new QueueRepackService().repackChannel(CHANNEL_ID);

    expect(count).toBe(0);
    expect(fakeRepo.moveCalls).toHaveLength(0);
  });

  it('reschedules an expanding queue without conflict (R1 control)', async () => {
    fakeRepo.seed(CHANNEL_ID, [
      kyivDate('05:00:01'),
      kyivDate('05:30:01'),
      kyivDate('06:00:01'),
    ]);
    getPostIntervalMock.mockResolvedValue(60);

    const count = await new QueueRepackService().repackChannel(CHANNEL_ID);

    expect(count).toBe(3);
    expect(fakeRepo.holders.map((h) => h.scheduledTime)).toEqual([
      kyivDate('05:00:01'),
      kyivDate('06:00:01'),
      kyivDate('07:00:01'),
    ]);
  });

  it('reschedules a queue with a late trailing post without conflict (R1 failing case 1)', async () => {
    fakeRepo.seed(CHANNEL_ID, [
      kyivDate('05:00:01'),
      kyivDate('05:15:01'),
      kyivDate('05:30:01'),
      kyivDate('05:45:01'),
      kyivDate('06:00:01'),
      kyivDate('13:00:01'),
    ]);
    getPostIntervalMock.mockResolvedValue(60);

    const count = await new QueueRepackService().repackChannel(CHANNEL_ID);

    expect(count).toBe(6);
    expect(fakeRepo.holders.map((h) => h.scheduledTime)).toEqual([
      kyivDate('05:00:01'),
      kyivDate('06:00:01'),
      kyivDate('07:00:01'),
      kyivDate('08:00:01'),
      kyivDate('09:00:01'),
      kyivDate('10:00:01'),
    ]);
  });

  it('reschedules a mixed-interval queue with no gap without conflict (R1 failing case 2)', async () => {
    fakeRepo.seed(CHANNEL_ID, [
      kyivDate('05:00:01'),
      kyivDate('05:15:01'),
      kyivDate('05:30:01'),
      kyivDate('06:30:01'),
      kyivDate('07:30:01'),
      kyivDate('08:30:01'),
    ]);
    getPostIntervalMock.mockResolvedValue(30);

    const count = await new QueueRepackService().repackChannel(CHANNEL_ID);

    expect(count).toBe(6);
    expect(fakeRepo.holders.map((h) => h.scheduledTime)).toEqual([
      kyivDate('05:00:01'),
      kyivDate('05:30:01'),
      kyivDate('06:00:01'),
      kyivDate('06:30:01'),
      kyivDate('07:00:01'),
      kyivDate('07:30:01'),
    ]);
    // p0 (05:00) and p3 (06:30) stay put and do not need moveSlot calls
    expect(fakeRepo.moveCalls.map((c) => c.slotPostId)).not.toContain('p0');
    expect(fakeRepo.moveCalls.map((c) => c.slotPostId)).not.toContain('p3');
  });

  it('recovers a half-rescheduled queue without conflict', async () => {
    // Queue left in a mixed state: early posts still at 15-min spacing, tail already shifted
    fakeRepo.seed(CHANNEL_ID, [
      kyivDate('05:00:01'),
      kyivDate('05:15:01'),
      kyivDate('05:30:01'),
      kyivDate('08:00:01'),
      kyivDate('09:00:01'),
      kyivDate('10:00:01'),
    ]);
    getPostIntervalMock.mockResolvedValue(30);

    const count = await new QueueRepackService().repackChannel(CHANNEL_ID);

    expect(count).toBe(6);
    expect(fakeRepo.holders.map((h) => h.scheduledTime)).toEqual([
      kyivDate('05:00:01'),
      kyivDate('05:30:01'),
      kyivDate('06:00:01'),
      kyivDate('06:30:01'),
      kyivDate('07:00:01'),
      kyivDate('07:30:01'),
    ]);
  });

  it('keeps same-slot replies attached to their post when moving later, earlier, or staying put', async () => {
    fakeRepo.seed(
      CHANNEL_ID,
      [
        kyivDate('05:00:01'), // stays put
        kyivDate('05:15:01'), // moves later -> 05:30:01
        kyivDate('05:30:01'), // moves later -> 06:00:01
        kyivDate('06:30:01'), // stays put
        kyivDate('07:30:01'), // moves earlier -> 07:00:01
        kyivDate('08:30:01'), // moves earlier -> 07:30:01
      ],
      [
        { parentIndex: 0, id: 'r-stay' },
        { parentIndex: 1, id: 'r-later' },
        { parentIndex: 4, id: 'r-earlier' },
      ]
    );
    getPostIntervalMock.mockResolvedValue(30);

    await new QueueRepackService().repackChannel(CHANNEL_ID);

    expect(fakeRepo.sameSlotReplies).toEqual([
      { _id: 'r-stay', slotPostId: 'p0', scheduledTime: kyivDate('05:00:01'), sameSlot: true },
      { _id: 'r-later', slotPostId: 'p1', scheduledTime: kyivDate('05:30:01'), sameSlot: true },
      { _id: 'r-earlier', slotPostId: 'p4', scheduledTime: kyivDate('07:00:01'), sameSlot: true },
    ]);
  });

  it('handles interleaved earlier, later, and earlier moves including p0 moving earlier', async () => {
    // p0: 05:30 -> 05:00 (earlier), p1: 05:45 -> 06:00 (later),
    // p2: 06:00 -> 07:00 (later), p3: 10:00 -> 08:00 (earlier)
    fakeRepo.seed(CHANNEL_ID, [
      kyivDate('05:30:01'),
      kyivDate('05:45:01'),
      kyivDate('06:00:01'),
      kyivDate('10:00:01'),
    ]);
    getPostIntervalMock.mockResolvedValue(60);

    const count = await new QueueRepackService().repackChannel(CHANNEL_ID);

    expect(count).toBe(4);
    expect(fakeRepo.holders.map((h) => h.scheduledTime)).toEqual([
      kyivDate('05:00:01'),
      kyivDate('06:00:01'),
      kyivDate('07:00:01'),
      kyivDate('08:00:01'),
    ]);
  });

  it('reschedules across an active sleep window without conflict', async () => {
    vi.setSystemTime(kyivDate('00:20:00'));
    getSleepWindowMock.mockResolvedValue({ startHour: 1, endHour: 9 });
    fakeRepo.seed(CHANNEL_ID, [
      kyivDate('00:30:01'),
      kyivDate('01:00:01'),
      kyivDate('09:00:01'),
      kyivDate('09:15:01'),
      kyivDate('09:30:01'),
      kyivDate('12:00:01'),
    ]);
    getPostIntervalMock.mockResolvedValue(30);

    const count = await new QueueRepackService().repackChannel(CHANNEL_ID);

    expect(count).toBe(6);
    expect(fakeRepo.holders.map((h) => h.scheduledTime)).toEqual([
      kyivDate('00:30:01'),
      kyivDate('01:00:01'),
      kyivDate('09:00:01'),
      kyivDate('09:30:01'),
      kyivDate('10:00:01'),
      kyivDate('10:30:01'),
    ]);
  });
});
