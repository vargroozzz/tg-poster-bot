import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GrammyError, type Api } from 'grammy';
import type { ISession } from '../../../database/models/session.model.js';
import type { MessageContent } from '../../../types/message.types.js';

const mockSession = { current: null as ISession | null };
const mockSessionSvc = {
  findById: vi.fn().mockImplementation(() => Promise.resolve(mockSession.current)),
  update: vi.fn().mockResolvedValue(null),
};

vi.mock('../../../shared/di/container.js', () => ({
  DIContainer: { resolve: vi.fn().mockReturnValue(mockSessionSvc) },
}));
vi.mock('../../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../database/models/posting-channel.model.js', () => ({
  PostingChannel: { findOne: vi.fn().mockReturnValue({ lean: () => Promise.resolve({ channelId: '-100999', channelTitle: 'Target' }) }) },
}));
vi.mock('../../../utils/time-slots.js', () => ({
  findNextAvailableSlot: vi.fn().mockResolvedValue(new Date('2026-12-23T12:00:01Z')),
  formatSlotTime: vi.fn().mockReturnValue('14:00'),
}));

const { PreviewSenderService } = await import('../preview-sender.service.js');

const USER_ID = 1001;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PreviewSenderService — forward-and-reply & dropped external reply', () => {
  it('shows the forwarded original followed by the reply replying to it (quote included)', async () => {
    mockSession.current = {
      _id: 'sess-1',
      selectedChannel: '-100999',
      selectedAction: 'transform',
      forwardBeforeReply: {
        chatId: USER_ID,
        messageId: 50,
        content: { type: 'text', text: 'Original' },
      },
      originalMessage: {
        message_id: 51,
        date: 0,
        chat: { id: USER_ID, type: 'private' },
        text: 'Owner reply',
        external_reply: {
          origin: { type: 'channel', date: 0, chat: { id: -100500, type: 'channel', title: 'Other' }, message_id: 42 },
          chat: { id: -100500, type: 'channel', title: 'Other' },
          message_id: 42,
        },
        quote: { text: 'Original', position: 0 },
      },
    } as unknown as ISession;

    const forwardMessage = vi.fn().mockResolvedValue({ message_id: 600 });
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({ message_id: 601 }) // reply preview
      .mockResolvedValueOnce({ message_id: 602 }); // control message
    const api = { forwardMessage, sendMessage } as unknown as Api;

    const controlId = await new PreviewSenderService(api).sendPreview(
      USER_ID,
      { type: 'text', text: 'Owner reply' },
      'sess-1'
    );

    expect(controlId).toBe(602);
    expect(forwardMessage).toHaveBeenCalledWith(USER_ID, USER_ID, 50);
    expect(sendMessage).toHaveBeenNthCalledWith(
      1,
      USER_ID,
      'Owner reply',
      expect.objectContaining({
        reply_parameters: { chat_id: USER_ID, message_id: 600, quote: 'Original', quote_position: 0 },
      })
    );
    expect(mockSessionSvc.update).toHaveBeenCalledWith('sess-1', {
      previewMessageIds: [600, 601],
      previewContentMessageId: 601,
    });
  });

  it('drops only the quote in preview if Telegram rejects it', async () => {
    mockSession.current = {
      _id: 'sess-q',
      selectedChannel: '-100999',
      selectedAction: 'transform',
      forwardBeforeReply: {
        chatId: USER_ID,
        messageId: 50,
        content: { type: 'text', text: 'Original' },
      },
      originalMessage: {
        message_id: 51,
        date: 0,
        chat: { id: USER_ID, type: 'private' },
        text: 'Owner reply',
        external_reply: {
          origin: { type: 'channel', date: 0, chat: { id: -100500, type: 'channel', title: 'Other' }, message_id: 42 },
          chat: { id: -100500, type: 'channel', title: 'Other' },
          message_id: 42,
        },
        quote: { text: 'bad', position: 0 },
      },
    } as unknown as ISession;

    const forwardMessage = vi.fn().mockResolvedValue({ message_id: 600 });
    const quoteErr = new GrammyError(
      'Call failed!',
      { ok: false, error_code: 400, description: 'Bad Request: QUOTE_TEXT_INVALID' },
      'sendMessage',
      {}
    );
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(quoteErr)
      .mockResolvedValueOnce({ message_id: 601 })
      .mockResolvedValueOnce({ message_id: 602 });
    const api = { forwardMessage, sendMessage } as unknown as Api;

    await new PreviewSenderService(api).sendPreview(USER_ID, { type: 'text', text: 'Owner reply' }, 'sess-q');

    expect(sendMessage.mock.calls[1][2].reply_parameters).toEqual({ chat_id: USER_ID, message_id: 600 });
  });

  it('forwards an album original and previews a media reply replying to its first item', async () => {
    mockSession.current = {
      _id: 'sess-album',
      selectedChannel: '-100999',
      selectedAction: 'transform',
      forwardBeforeReply: {
        chatId: USER_ID,
        messageId: 70,
        mediaGroupMessageIds: [70, 71],
        content: {
          type: 'media_group',
          mediaGroup: [
            { type: 'photo', fileId: 'a' },
            { type: 'photo', fileId: 'b' },
          ],
        },
      },
      originalMessage: { message_id: 72, date: 0, chat: { id: USER_ID, type: 'private' } },
    } as unknown as ISession;

    const forwardMessages = vi.fn().mockResolvedValue([{ message_id: 610 }, { message_id: 611 }]);
    const sendPhoto = vi.fn().mockResolvedValue({ message_id: 612 });
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 613 });
    const api = { forwardMessages, sendPhoto, sendMessage } as unknown as Api;

    const photoContent: MessageContent = { type: 'photo', fileId: 'reply-img', text: 'Nice shot' };
    await new PreviewSenderService(api).sendPreview(USER_ID, photoContent, 'sess-album');

    expect(forwardMessages).toHaveBeenCalledWith(USER_ID, USER_ID, [70, 71]);
    expect(sendPhoto).toHaveBeenCalledWith(
      USER_ID,
      'reply-img',
      expect.objectContaining({
        reply_parameters: { chat_id: USER_ID, message_id: 610 },
      })
    );
    expect(mockSessionSvc.update).toHaveBeenCalledWith('sess-album', {
      previewMessageIds: [610, 611, 612],
      previewContentMessageId: 612,
    });
  });

  it('omits reply context completely when the owner chose Publish without original', async () => {
    mockSession.current = {
      _id: 'sess-drop',
      selectedChannel: '-100999',
      selectedAction: 'transform',
      dropExternalReply: true,
      originalMessage: {
        message_id: 51,
        date: 0,
        chat: { id: USER_ID, type: 'private' },
        text: 'Standalone post',
        external_reply: {
          origin: { type: 'channel', date: 0, chat: { id: -100500, type: 'channel', title: 'Locked' }, message_id: 42 },
          chat: { id: -100500, type: 'channel', title: 'Locked' },
          message_id: 42,
        },
      },
    } as unknown as ISession;

    const forwardMessage = vi.fn();
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({ message_id: 700 })
      .mockResolvedValueOnce({ message_id: 701 });
    const api = { forwardMessage, sendMessage } as unknown as Api;

    await new PreviewSenderService(api).sendPreview(USER_ID, { type: 'text', text: 'Standalone post' }, 'sess-drop');

    expect(forwardMessage).not.toHaveBeenCalled();
    expect(sendMessage.mock.calls[0][2]).not.toHaveProperty('reply_parameters');
  });

  it('cleans up the forwarded preview message if sending the reply throws', async () => {
    mockSession.current = {
      _id: 'sess-err',
      selectedChannel: '-100999',
      selectedAction: 'transform',
      forwardBeforeReply: {
        chatId: USER_ID,
        messageId: 50,
        content: { type: 'text', text: 'Original' },
      },
      originalMessage: { message_id: 51, date: 0, chat: { id: USER_ID, type: 'private' } },
    } as unknown as ISession;

    const forwardMessage = vi.fn().mockResolvedValue({ message_id: 800 });
    const sendMessage = vi.fn().mockRejectedValue(new Error('message is too long'));
    const deleteMessage = vi.fn().mockResolvedValue(true);
    const api = { forwardMessage, sendMessage, deleteMessage } as unknown as Api;

    await expect(
      new PreviewSenderService(api).sendPreview(USER_ID, { type: 'text', text: 'x'.repeat(5000) }, 'sess-err')
    ).rejects.toThrow('message is too long');

    expect(deleteMessage).toHaveBeenCalledWith(USER_ID, 800);
  });
});
