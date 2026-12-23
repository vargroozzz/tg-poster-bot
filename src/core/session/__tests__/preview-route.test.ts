import { describe, it, expect } from 'vitest';
import { classifyScheduleConfirm, hasPlaceableText, publishedReplyTarget, textAboveFor } from '../preview-route.js';
import { editSeed } from '../session.service.js';
import type { ISession } from '../../../database/models/session.model.js';
import type { IScheduledPost } from '../../../database/models/scheduled-post.model.js';

// Only the fields the classifier reads; the rest of ISession is irrelevant here.
const session = (o: Partial<ISession>): ISession => o as ISession;

const completeEdit: Partial<ISession> = {
  editingPostId: 'post1',
  editingRawContent: { type: 'text', text: 'hi' } as ISession['editingRawContent'],
  editingOriginalForward: { messageId: 1, chatId: 1 } as ISession['editingOriginalForward'],
  editingOriginalScheduledTime: new Date(),
  editingOriginalChannelId: 'chA',
};

describe('classifyScheduleConfirm — edit sessions', () => {
  // Corruption is not a route — confirmEdit's guard owns that. A field-incomplete
  // edit still routes by channel; the downstream guard catches the missing fields.
  it('routes an incomplete edit by channel rather than flagging corruption', () => {
    expect(classifyScheduleConfirm(session({ editingPostId: 'post1', selectedChannel: 'chA' }))).toBe('edit-move-channel');
  });

  it('routes same-channel edits to edit-same-channel', () => {
    expect(classifyScheduleConfirm(session({ ...completeEdit, selectedChannel: 'chA' }))).toBe('edit-same-channel');
  });

  it('routes channel-change edits to edit-move-channel', () => {
    expect(classifyScheduleConfirm(session({ ...completeEdit, selectedChannel: 'chB' }))).toBe('edit-move-channel');
  });
});

describe('classifyScheduleConfirm — reply sessions', () => {
  it('routes together replies to reply-together', () => {
    expect(
      classifyScheduleConfirm(session({ isReply: true, replyParentPostId: 'p1', replyMode: 'together' }))
    ).toBe('reply-together');
  });

  it('routes separated (and unset-mode) replies to reply-separated', () => {
    expect(
      classifyScheduleConfirm(session({ isReply: true, replyParentPostId: 'p1', replyMode: 'separated' }))
    ).toBe('reply-separated');
    expect(
      classifyScheduleConfirm(session({ isReply: true, replyParentPostId: 'p1' }))
    ).toBe('reply-separated');
  });

  it('routes a reply to an already-published post to reply-published', () => {
    expect(
      classifyScheduleConfirm(session({ isReply: true, replyToChannelId: 'chA', replyToMessageId: 42 }))
    ).toBe('reply-published');
  });

  it('treats an incomplete reply session (no parent) as normal', () => {
    expect(classifyScheduleConfirm(session({ isReply: true }))).toBe('normal');
  });
});

describe('classifyScheduleConfirm — normal & forward-and-reply', () => {
  it('routes a plain scheduling confirm to normal', () => {
    expect(classifyScheduleConfirm(session({ selectedChannel: 'chA' }))).toBe('normal');
  });

  it('routes an external-reply session with forwardBeforeReply to forward-and-reply', () => {
    expect(
      classifyScheduleConfirm(
        session({
          selectedChannel: 'chA',
          forwardBeforeReply: { chatId: 1001, messageId: 50, content: { type: 'text', text: 'orig' } },
        })
      )
    ).toBe('forward-and-reply');
  });

  it('keeps non-owner proposals routing to normal so owner review stays unchanged', () => {
    expect(
      classifyScheduleConfirm(
        session({ selectedChannel: 'chA', proposalPending: true, proposedByUserId: 2002 })
      )
    ).toBe('normal');
  });

  it('prefers the edit route over reply/normal when editingPostId is set', () => {
    expect(
      classifyScheduleConfirm(session({ ...completeEdit, selectedChannel: 'chA', isReply: true, replyParentPostId: 'p1' }))
    ).toBe('edit-same-channel');
  });
});

describe('hasPlaceableText / textAboveFor', () => {
  const withPhoto = (caption?: string): Partial<ISession> => ({
    originalMessage: { message_id: 1, caption } as ISession['originalMessage'],
  });

  it('counts the original text, kept or quoted', () => {
    expect(hasPlaceableText(session({ ...withPhoto('hi'), textHandling: 'keep' }))).toBe(true);
    expect(hasPlaceableText(session({ ...withPhoto('hi'), textHandling: 'quote' }))).toBe(true);
  });

  it('counts custom text even when the original was dropped', () => {
    expect(
      hasPlaceableText(session({ ...withPhoto('hi'), textHandling: 'remove', customText: 'mine' }))
    ).toBe(true);
  });

  it('counts a caption living on any album item', () => {
    expect(
      hasPlaceableText(
        session({
          textHandling: 'keep',
          mediaGroupMessages: [
            { message_id: 1 },
            { message_id: 2, caption: 'hi' },
          ] as ISession['mediaGroupMessages'],
        })
      )
    ).toBe(true);
  });

  it('rejects a post left with nothing but the attribution row', () => {
    expect(hasPlaceableText(session({ ...withPhoto('hi'), textHandling: 'remove' }))).toBe(false);
    expect(hasPlaceableText(session({ ...withPhoto(), textHandling: 'keep' }))).toBe(false);
  });

  it('drops a stale placement once the text it was set for is gone', () => {
    expect(textAboveFor(session({ ...withPhoto('hi'), textHandling: 'keep', textAbove: true }))).toBe(true);
    expect(textAboveFor(session({ ...withPhoto('hi'), textHandling: 'remove', textAbove: true }))).toBeUndefined();
  });
});

// The published post an edit session's preview shows the reply against.
describe('publishedReplyTarget — edit of a reply', () => {
  const post = (o: Partial<IScheduledPost>): IScheduledPost => ({ _id: 'p1', ...o }) as unknown as IScheduledPost;

  it('keeps the target of a reply whose parent is published', () => {
    const seed = editSeed(post({ parentPostId: 'parent', replyToChannelId: 'chA', replyToMessageId: 7 }));
    expect(publishedReplyTarget(session(seed))).toEqual({ replyToChannelId: 'chA', replyToMessageId: 7 });
  });

  it('has none for a reply still waiting on its parent (the parent link carries it)', () => {
    expect(publishedReplyTarget(session(editSeed(post({ parentPostId: 'parent' }))))).toBeUndefined();
  });

  it('has none for a plain post', () => {
    expect(publishedReplyTarget(session(editSeed(post({}))))).toBeUndefined();
  });
});
