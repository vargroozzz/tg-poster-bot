import { describe, it, expect, vi } from 'vitest';
import { GrammyError, HttpError, type Api } from 'grammy';
import { PostPublisherService } from '../post-publisher.service.js';
import type { IScheduledPost } from '../../../database/models/scheduled-post.model.js';

// A reply released by its published parent: replyTo* names the parent's message.
const reply = (overrides: Partial<IScheduledPost> = {}) =>
  ({
    targetChannelId: '-1001111',
    content: { type: 'text', text: 'hello reply' },
    action: 'transform',
    originalForward: { messageId: 1, chatId: 100 },
    replyToMessageId: 99,
    replyToChannelId: '-1002222',
    ...overrides,
  }) as IScheduledPost;

describe('PostPublisherService.publish, a reply', () => {
  it('sends a transform reply with reply_parameters to its own channel', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 42 });
    expect(await new PostPublisherService({ sendMessage } as unknown as Api).publish(reply())).toBe(42);
    expect(sendMessage).toHaveBeenCalledWith('-1001111', 'hello reply', expect.objectContaining({
      reply_parameters: { message_id: 99, chat_id: -1002222 },
    }));
  });

  it('copies a forward reply, as forwardMessage takes no reply_parameters', async () => {
    const copyMessage = vi.fn().mockResolvedValue({ message_id: 77 });
    const post = reply({ action: 'forward', originalForward: { messageId: 55, chatId: 200 } });
    expect(await new PostPublisherService({ copyMessage } as unknown as Api).publish(post)).toBe(77);
    expect(copyMessage).toHaveBeenCalledWith('-1001111', 200, 55, expect.objectContaining({
      reply_parameters: { message_id: 99, chat_id: -1002222 },
    }));
  });

  const sourceReply = reply({
    replyToMessageId: undefined,
    replyToChannelId: undefined,
    originalForward: { messageId: 1, chatId: 100, replyParameters: { chatId: -1003333, messageId: 7 } },
  });
  const quotedReply = reply({ originalForward: { messageId: 1, chatId: 100, replyQuote: { text: 'part', position: 3 } } });
  const album = { type: 'media_group' as const, mediaGroup: [{ type: 'photo' as const, fileId: 'a' }, { type: 'photo' as const, fileId: 'b' }] };
  const refusal = (description: string, error_code = 400) =>
    new GrammyError('Call failed!', { ok: false, error_code, description }, 'sendMessage', {});
  const notFound = refusal('Bad Request: message to be replied not found');

  // Telegram ignores allow_sending_without_reply across chats, so the link itself has to go.
  it.each([
    { branch: "the bot's own reply", method: 'sendMessage', post: reply(), sent: { message_id: 44 } },
    { branch: "the source's own reply", method: 'sendMessage', post: sourceReply, sent: { message_id: 44 } },
    { branch: 'a quoted reply', method: 'sendMessage', post: quotedReply, sent: { message_id: 44 } },
    { branch: 'an album reply', method: 'sendMediaGroup', post: reply({ content: album }), sent: [{ message_id: 44 }, { message_id: 45 }] },
    { branch: 'a copied forward reply', method: 'copyMessage', post: reply({ action: 'forward' }), sent: { message_id: 44 } },
  ])('posts $branch without the link when its target is gone', async ({ method, post, sent }) => {
    const send = vi.fn().mockRejectedValueOnce(notFound).mockResolvedValue(sent);
    expect(await new PostPublisherService({ [method]: send } as unknown as Api).publish(post)).toBe(44);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0].at(-1)).toHaveProperty('reply_parameters');
    expect(send.mock.calls[1].at(-1)).not.toHaveProperty('reply_parameters');
  });

  // The owner replied, text only, to a post in another channel (external_reply).
  describe('a text reply to a post in another channel', () => {
    const quote = { text: 'part', position: 3 };
    const toCopy = reply({
      ...sourceReply,
      originalForward: {
        messageId: 1,
        chatId: 100,
        replyParameters: { chatId: -1003333, messageId: 7, quote, origin: { chatId: -1004444, messageId: 8 } },
      },
    });
    const notMember = refusal('Forbidden: bot is not a member of the channel chat', 403);
    const publishWith = async (post: IScheduledPost, ...refusals: Error[]) => {
      const sendMessage = refusals.reduce((mock, error) => mock.mockRejectedValueOnce(error), vi.fn()).mockResolvedValue({ message_id: 44 });
      expect(await new PostPublisherService({ sendMessage } as unknown as Api).publish(post)).toBe(44);
      return sendMessage.mock.calls.map(([, , options]) => options.reply_parameters);
    };

    it('is a real reply when the bot is in the chat it was made in', async () => {
      expect(await publishWith(sourceReply)).toEqual([{ chat_id: -1003333, message_id: 7 }]);
      expect(await publishWith(toCopy)).toEqual([{ chat_id: -1003333, message_id: 7, quote: 'part', quote_position: 3 }]);
    });

    it('replies to the original post, quote included, when only its copy is out of reach', async () => {
      expect((await publishWith(toCopy, notFound)).at(-1)).toEqual({ chat_id: -1004444, message_id: 8, quote: 'part', quote_position: 3 });
      expect((await publishWith(toCopy, notMember)).at(-1)).toHaveProperty('chat_id', -1004444);
    });

    it('keeps the link but drops the quote when the original no longer has the quoted text', async () => {
      const rejectedQuote = refusal('Bad Request: QUOTE_TEXT_INVALID');
      expect((await publishWith(toCopy, notFound, rejectedQuote)).at(-1)).toEqual({ chat_id: -1004444, message_id: 8 });
    });

    it('goes out without the link when the bot is in neither chat', async () => {
      const targets = await publishWith(toCopy, notFound, notFound);
      expect(targets).toHaveLength(3);
      expect(targets[2]).toBeUndefined();
    });
  });

  // Anything but a refusal naming the target may have been sent, or would be refused again.
  it.each([
    refusal('Bad Gateway: message to be replied not found', 502),
    refusal('Bad Request: not enough rights to send text messages to the chat'),
    new HttpError("Network request for 'sendMessage' failed!", new Error('ECONNRESET')),
  ])('does not send again after another error: $message', async (error) => {
    const sendMessage = vi.fn().mockRejectedValue(error);
    await expect(new PostPublisherService({ sendMessage } as unknown as Api).publish(reply())).rejects.toBe(error);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('quotes the parent', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 42 });
    await new PostPublisherService({ sendMessage } as unknown as Api).publish(quotedReply);
    expect(sendMessage).toHaveBeenCalledWith('-1001111', 'hello reply', expect.objectContaining({
      reply_parameters: { message_id: 99, chat_id: -1002222, quote: 'part', quote_position: 3 },
    }));
  });

  it('retries without the quote when Telegram rejects it', async () => {
    const sendMessage = vi.fn()
      .mockRejectedValueOnce(new Error('Call to sendMessage failed! (400: Bad Request: QUOTE_TEXT_INVALID)'))
      .mockResolvedValue({ message_id: 43 });
    expect(await new PostPublisherService({ sendMessage } as unknown as Api).publish(quotedReply)).toBe(43);
    expect(sendMessage).toHaveBeenLastCalledWith('-1001111', 'hello reply', expect.objectContaining({
      reply_parameters: { message_id: 99, chat_id: -1002222 },
    }));
  });
});
