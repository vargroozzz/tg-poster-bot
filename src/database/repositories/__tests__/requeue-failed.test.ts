import { describe, it, expect, vi } from 'vitest';

const slot = new Date('2026-11-26T12:00:01Z');
const findNextAvailableSlotMock = vi.fn(async () => slot);
vi.mock('../../../utils/time-slots.js', () => ({ findNextAvailableSlot: findNextAvailableSlotMock }));

const { ScheduledPostRepository, PARENT_FAILED, PARENT_DROPPED } = await import('../scheduled-post.repository.js');

// Replies by parent id: p1 ← r1 (same-slot) ← r2 (separated), and p1 ← r3 (same-slot).
const tree: Record<string, Array<{ id: string; sameSlot?: boolean }>> = {
  p1: [
    { id: 'r1', sameSlot: true },
    { id: 'r3', sameSlot: true },
  ],
  r1: [{ id: 'r2' }],
};

const repoWith = (failed: object | null) => {
  const model = {
    findOne: vi.fn().mockResolvedValue(failed),
    findOneAndUpdate: vi.fn().mockResolvedValue(failed),
    find: vi.fn(({ parentPostId }: { parentPostId: string }) => ({
      sort: vi.fn().mockResolvedValue(
        (tree[parentPostId] ?? []).map(({ id, sameSlot }) => ({
          _id: { toString: () => id },
          sameSlot,
          targetChannelId: '-100123',
        }))
      ),
    })),
    updateOne: vi.fn().mockResolvedValue({}),
    updateMany: vi.fn().mockResolvedValue({}),
  };
  const repo = new ScheduledPostRepository();
  Reflect.set(repo, 'model', model);
  return { repo, model };
};

describe('ScheduledPostRepository.requeueIfFailed', () => {
  it('requeues the post in its own slot and brings back the replies that failed with it', async () => {
    const { repo, model } = repoWith({ _id: 'p1', targetChannelId: '-100123' });

    expect(await repo.requeueIfFailed('p1')).toBe(slot);
    expect(model.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'p1', status: 'failed' },
      expect.objectContaining({ $set: { status: 'pending', scheduledTime: slot, sameSlot: false } })
    );
    expect(model.find).toHaveBeenCalledWith(
      { parentPostId: 'p1', status: 'failed', error: PARENT_FAILED },
      { _id: 1, sameSlot: 1, targetChannelId: 1 }
    );
    expect(model.updateMany).toHaveBeenCalledWith({ slotPostId: 'p1', sameSlot: true }, { $set: { scheduledTime: slot } });
    // r1 and r3 (same-slot) restored via updateMany with slotPostId 'p1' and scheduledTime;
    // r2 (separated under r1) gets a free slot not before the parent's new slot via updateOne.
    expect(findNextAvailableSlotMock).toHaveBeenCalledWith('-100123', slot);
    expect(model.updateMany).toHaveBeenCalledWith(
      expect.anything(),
      { $set: { status: 'waiting_parent', scheduledTime: slot, slotPostId: 'p1' }, $unset: { error: '' } }
    );
    expect(model.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: expect.anything() }),
      { $set: { status: 'waiting_parent', scheduledTime: slot, sameSlot: false }, $unset: { error: '' } }
    );
    expect(model.updateMany).toHaveBeenCalledTimes(2);
  });

  it('does nothing to a post that is not failed', async () => {
    const { repo, model } = repoWith(null);

    expect(await repo.requeueIfFailed('p1')).toBeNull();
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
    expect(model.updateMany).not.toHaveBeenCalled();
  });
});

describe('ScheduledPostRepository.deleteIfFailed', () => {
  it('deletes only a failed post, and lists its replies on their own', async () => {
    const repo = new ScheduledPostRepository();
    const findOneAndDelete = vi.fn().mockResolvedValueOnce({ _id: 'p1' }).mockResolvedValueOnce(null);
    const updateMany = vi.fn().mockResolvedValue({});
    Reflect.set(repo, 'model', { findOneAndDelete, updateMany });

    expect(await repo.deleteIfFailed('p1')).toBe(true);
    expect(await repo.deleteIfFailed('p2')).toBe(false);
    expect(findOneAndDelete).toHaveBeenCalledWith({ _id: 'p1', status: 'failed' });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith(
      { parentPostId: 'p1', status: 'failed', error: PARENT_FAILED },
      { $set: { error: PARENT_DROPPED }, $unset: { parentPostId: '' } }
    );
  });
});

describe('ScheduledPostRepository.findFailed', () => {
  it('lists every failed post but the replies that failed only with their parent', async () => {
    const stored = [
      { _id: 'network', status: 'failed', error: "Network request for 'sendVideo' failed!" },
      { _id: 'permanent', status: 'failed', error: 'Bad Request: message to be replied not found' },
      { _id: 'reply', status: 'failed', error: PARENT_FAILED },
      { _id: 'queued', status: 'pending' },
    ];
    const repo = new ScheduledPostRepository();
    // Applies the two conditions the query is made of, as Mongo would.
    const find = ({ status, error }: { status: string; error: { $ne: string } }) => ({
      sort: async () => stored.filter((p) => p.status === status && p.error !== error.$ne),
    });
    Reflect.set(repo, 'model', { find });

    expect((await repo.findFailed()).map((p) => p._id)).toEqual(['network', 'permanent']);
  });
});
