import { describe, it, expect } from 'vitest';
import { GrammyError } from 'grammy';
import { holdsText, isTextTooLong, messageHoldsText } from '../media-sender.service.js';
import { quoteBlocker } from '../../posting/reply-quote.js';
import type { IScheduledPost } from '../../../database/models/scheduled-post.model.js';
import type { MessageContent } from '../../../types/message.types.js';
import type { Message } from 'grammy/types';

const apiError = (description: string) =>
  new GrammyError('call failed', { ok: false, error_code: 400, description }, 'sendPhoto', {});

describe('isTextTooLong', () => {
  it("recognises Telegram's caption and message length errors", () => {
    expect(isTextTooLong(apiError('Bad Request: message caption is too long'))).toBe(true);
    expect(isTextTooLong(apiError('Bad Request: message is too long'))).toBe(true);
  });

  it('ignores other errors', () => {
    expect(isTextTooLong(apiError('Bad Request: chat not found'))).toBe(false);
    expect(isTextTooLong(new Error('message caption is too long'))).toBe(false);
  });
});

describe('holdsText', () => {
  it('is false for the types Telegram sends without a caption', () => {
    const captionless: MessageContent['type'][] = ['sticker', 'dice', 'video_note', 'contact', 'location', 'venue', 'poll'];
    expect(captionless.map(holdsText)).toEqual(Array(7).fill(false));
    expect(holdsText('photo')).toBe(true);
    expect(holdsText('text')).toBe(true);
  });

  it('reads a source message by its field', () => {
    expect(messageHoldsText({ sticker: {} } as unknown as Message)).toBe(false);
    expect(messageHoldsText({ photo: [] } as unknown as Message)).toBe(true);
  });
});

type QuotePost = Pick<IScheduledPost, 'content' | 'action' | 'originalForward'>;
const post = (over: Partial<QuotePost>): QuotePost =>
  ({ content: { type: 'photo', fileId: 'f', text: 'hi' }, action: 'transform', originalForward: { messageId: 1, chatId: 1 }, ...over }) as QuotePost;

describe('quoteBlocker', () => {
  it('lets a post with shown text be quoted', () => {
    expect(quoteBlocker(post({}))).toBeUndefined();
  });

  it('blocks a post without text, or whose type shows none', () => {
    expect(quoteBlocker(post({ content: { type: 'photo', fileId: 'f' } }))).toBe('no_text');
    expect(quoteBlocker(post({ content: { type: 'sticker', fileId: 'f' } }))).toBe('no_text');
  });

  it('blocks a forwarded album, replied to via a first message that may lack the text', () => {
    expect(
      quoteBlocker(post({ action: 'forward', originalForward: { messageId: 1, chatId: 1, mediaGroupMessageIds: [1, 2] } }))
    ).toBe('bulk_forward');
  });
});
