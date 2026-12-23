import { describe, it, expect } from 'vitest';
import { editEntryBlocker, movedReplyFields } from '../edit-entry.js';

describe('editEntryBlocker', () => {
  it('blocks an already published post', () => {
    expect(editEntryBlocker({ status: 'posted' }, 1)).toMatch(/already published/);
  });

  it('blocks a post currently being published', () => {
    expect(editEntryBlocker({ status: 'publishing' }, 1)).toMatch(/being published/);
  });

  // ✅ Schedule on its edit puts it back in the queue (see /failed).
  it('lets a failed post through', () => {
    expect(editEntryBlocker({ status: 'failed' }, 1)).toBeUndefined();
  });

  it('blocks when no posting channels exist', () => {
    expect(editEntryBlocker({ status: 'pending' }, 0)).toMatch(/No posting channels/);
  });

  it('lets a queued post with a channel through', () => {
    expect(editEntryBlocker({ status: 'pending' }, 1)).toBeUndefined();
    expect(editEntryBlocker({ status: 'waiting_parent' }, 2)).toBeUndefined();
  });
});

describe('movedReplyFields', () => {
  it('keeps the published message a reply answers', () => {
    expect(
      movedReplyFields({ status: 'pending', parentPostId: 'p', replyToChannelId: 'chA', replyToMessageId: 7 })
    ).toEqual({ replyTo: { replyToChannelId: 'chA', replyToMessageId: 7 }, parentPostId: undefined });
  });

  it('keeps the queued parent a reply waits on', () => {
    expect(movedReplyFields({ status: 'waiting_parent', parentPostId: 'p' })).toEqual({
      replyTo: undefined,
      parentPostId: 'p',
    });
  });

  it('keeps a waiting same-slot reply in its slot, and lets one whose parent went out take its own', () => {
    const scheduledTime = new Date('2026-01-15T12:00:01Z');
    const sameSlot = { _id: 'r', scheduledTime, sameSlot: true, slotPostId: 'root', parentPostId: 'p' };
    expect(movedReplyFields({ ...sameSlot, status: 'waiting_parent' }).sameSlot).toEqual({ slotPostId: 'root', scheduledTime });
    expect(movedReplyFields({ ...sameSlot, status: 'pending' }).sameSlot).toBeUndefined();
  });

  it('has nothing for a plain post', () => {
    expect(movedReplyFields({ status: 'pending' })).toEqual({ replyTo: undefined, parentPostId: undefined });
  });
});
