import { describe, it, expect, vi } from 'vitest';
import { GrammyError, HttpError, type Api } from 'grammy';
import type { ExternalReplyInfo, Message } from 'grammy/types';
import {
  buildForwardBeforeReply,
  buildReplyForwardInfo,
  inspectExternalReply,
  matchesExpectedOrigin,
  resolveExternalReply,
  shouldInterceptExternalReply,
  stripExternalReply,
  toParentForwardInfo,
} from '../external-reply.js';

const BOT_ID = 9001;
const OWNER_ID = 1001;

const apiError = (description: string, error_code = 400) =>
  new GrammyError('Call failed!', { ok: false, error_code, description }, 'test', {});

const channelExt = (overrides?: {
  chatId?: number;
  messageId?: number;
  title?: string;
  username?: string;
}): ExternalReplyInfo => {
  const chat = {
    id: overrides?.chatId ?? -100500,
    type: 'channel' as const,
    title: overrides?.title ?? 'Other Channel',
    ...(overrides?.username ? { username: overrides.username } : {}),
  };
  const messageId = overrides?.messageId ?? 42;
  return {
    origin: { type: 'channel', date: 100, chat, message_id: messageId },
    chat,
    message_id: messageId,
  };
};

const discussionCopyExt = (overrides?: {
  groupId?: number;
  groupMsgId?: number;
  channelId?: number;
  channelMsgId?: number;
  channelUsername?: string;
}): ExternalReplyInfo => ({
  origin: {
    type: 'channel',
    date: 100,
    chat: {
      id: overrides?.channelId ?? -100600,
      type: 'channel',
      title: 'Origin Channel',
      ...(overrides?.channelUsername ? { username: overrides.channelUsername } : {}),
    },
    message_id: overrides?.channelMsgId ?? 77,
  },
  chat: {
    id: overrides?.groupId ?? -100700,
    type: 'supergroup',
    title: 'Discussion Group',
  },
  message_id: overrides?.groupMsgId ?? 88,
});

const extractText = (m: Message) => (m.text ? { type: 'text' as const, text: m.text } : null);

describe('resolveExternalReply', () => {
  it('keeps a real reply when the bot is an admin or member of the target channel (no forward)', async () => {
    const getChatMember = vi.fn().mockResolvedValue({ status: 'administrator' });
    const forwardMessage = vi.fn();
    const api = { getChatMember, forwardMessage } as unknown as Api;

    const result = await resolveExternalReply(api, BOT_ID, OWNER_ID, channelExt({ username: 'pub_ch' }), extractText);

    expect(result).toEqual({ kind: 'real_reply' });
    expect(getChatMember).toHaveBeenCalledWith(-100500, BOT_ID);
    expect(forwardMessage).not.toHaveBeenCalled();
  });

  it('keeps a real reply for a discussion-group copy when the bot is in the group', async () => {
    const getChatMember = vi.fn().mockImplementation((chatId: number) =>
      chatId === -100700
        ? Promise.resolve({ status: 'member' })
        : Promise.reject(apiError('Forbidden: bot is not a member of the channel chat', 403))
    );
    const forwardMessage = vi.fn();
    const api = { getChatMember, forwardMessage } as unknown as Api;

    const result = await resolveExternalReply(api, BOT_ID, OWNER_ID, discussionCopyExt(), extractText);

    expect(result).toEqual({ kind: 'real_reply' });
    expect(forwardMessage).not.toHaveBeenCalled();
  });

  it('keeps a real reply for a discussion-group copy when the bot is only in the original channel', async () => {
    const getChatMember = vi.fn().mockImplementation((chatId: number) =>
      chatId === -100600
        ? Promise.resolve({ status: 'administrator' })
        : Promise.reject(apiError('Bad Request: chat not found', 400))
    );
    const forwardMessage = vi.fn();
    const api = { getChatMember, forwardMessage } as unknown as Api;

    const result = await resolveExternalReply(api, BOT_ID, OWNER_ID, discussionCopyExt(), extractText);

    expect(result).toEqual({ kind: 'real_reply' });
    expect(forwardMessage).not.toHaveBeenCalled();
  });

  it('uses direct_forward with 0 extra taps if @username forwardMessage succeeds on a public channel', async () => {
    const getChatMember = vi.fn().mockRejectedValue(apiError('Bad Request: chat not found', 400));
    const forwardedMsg = {
      message_id: 501,
      date: 200,
      chat: { id: OWNER_ID, type: 'private' },
      text: 'Original post text',
      forward_origin: {
        type: 'channel',
        date: 100,
        chat: { id: -100500, type: 'channel', title: 'Other Channel', username: 'pub_ch' },
        message_id: 42,
      },
    } as Message;
    const forwardMessage = vi.fn().mockResolvedValue(forwardedMsg);
    const api = { getChatMember, forwardMessage } as unknown as Api;

    const result = await resolveExternalReply(api, BOT_ID, OWNER_ID, channelExt({ username: 'pub_ch' }), extractText);

    expect(forwardMessage).toHaveBeenCalledWith(OWNER_ID, '@pub_ch', 42);
    expect(result).toEqual({
      kind: 'direct_forward',
      forward: {
        chatId: OWNER_ID,
        messageId: 501,
        content: { type: 'text', text: 'Original post text' },
        fromChannelId: -100500,
        fromChannelUsername: 'pub_ch',
        fromChannelTitle: 'Other Channel',
        messageLink: 'https://t.me/pub_ch/42',
      },
    });
  });

  it('asks the owner to forward when a public channel @username probe returns MESSAGE_NOT_FOUND', async () => {
    const getChatMember = vi.fn().mockResolvedValue({ status: 'left' });
    const forwardMessage = vi.fn().mockRejectedValue(apiError('Bad Request: message to forward not found', 400));
    const api = { getChatMember, forwardMessage } as unknown as Api;

    const result = await resolveExternalReply(api, BOT_ID, OWNER_ID, channelExt({ username: 'pub_ch' }), extractText);

    expect(forwardMessage).toHaveBeenCalledWith(OWNER_ID, '@pub_ch', 42);
    expect(result).toEqual({
      kind: 'need_forward',
      channelTitle: 'Other Channel',
      expected: { channelId: -100500, channelMessageId: 42, channelTitle: 'Other Channel' },
    });
  });

  it('reports protected content before scheduling when Telegram blocks forwarding', async () => {
    const getChatMember = vi.fn().mockRejectedValue(apiError('Bad Request: chat not found', 400));
    const forwardMessage = vi.fn().mockRejectedValue(apiError("Bad Request: the message can't be forwarded", 400));
    const api = { getChatMember, forwardMessage } as unknown as Api;

    const result = await resolveExternalReply(api, BOT_ID, OWNER_ID, channelExt({ username: 'locked_ch' }), extractText);

    expect(result).toEqual({ kind: 'protected', channelTitle: 'Other Channel' });
  });

  it('asks the owner to forward for a private channel (no username) without probing forwardMessage', async () => {
    const getChatMember = vi.fn().mockRejectedValue(apiError('Bad Request: chat not found', 400));
    const forwardMessage = vi.fn();
    const api = { getChatMember, forwardMessage } as unknown as Api;

    const result = await resolveExternalReply(api, BOT_ID, OWNER_ID, channelExt(), extractText);

    expect(forwardMessage).not.toHaveBeenCalled();
    expect(result).toEqual({
      kind: 'need_forward',
      channelTitle: 'Other Channel',
      expected: { channelId: -100500, channelMessageId: 42, channelTitle: 'Other Channel' },
    });
  });

  it('prefers the original channel over the discussion group when the bot is in neither', async () => {
    const getChatMember = vi.fn().mockRejectedValue(apiError('Bad Request: chat not found', 400));
    const forwardMessage = vi.fn().mockRejectedValue(apiError('Bad Request: message to forward not found', 400));
    const api = { getChatMember, forwardMessage } as unknown as Api;

    const result = await resolveExternalReply(
      api,
      BOT_ID,
      OWNER_ID,
      discussionCopyExt({ channelUsername: 'orig_pub' }),
      extractText
    );

    expect(forwardMessage).toHaveBeenCalledWith(OWNER_ID, '@orig_pub', 77);
    expect(result).toEqual({
      kind: 'need_forward',
      channelTitle: 'Origin Channel',
      expected: { channelId: -100600, channelMessageId: 77, channelTitle: 'Origin Channel' },
    });
  });

  it('treats restricted bots by their is_member flag', async () => {
    const restrictedMember = {
      getChatMember: vi.fn().mockResolvedValue({ status: 'restricted', is_member: true }),
      forwardMessage: vi.fn(),
    } as unknown as Api;
    expect(await resolveExternalReply(restrictedMember, BOT_ID, OWNER_ID, channelExt(), extractText)).toEqual({
      kind: 'real_reply',
    });

    const restrictedLeft = {
      getChatMember: vi.fn().mockResolvedValue({ status: 'restricted', is_member: false }),
      forwardMessage: vi.fn(),
    } as unknown as Api;
    expect(await resolveExternalReply(restrictedLeft, BOT_ID, OWNER_ID, channelExt(), extractText)).toMatchObject({
      kind: 'need_forward',
    });
  });

  it('rethrows transient network errors instead of misclassifying reachability', async () => {
    const netErr = new HttpError("Network request for 'getChatMember' failed!", new Error('ETIMEDOUT'));
    const api = { getChatMember: vi.fn().mockRejectedValue(netErr) } as unknown as Api;

    await expect(resolveExternalReply(api, BOT_ID, OWNER_ID, channelExt(), extractText)).rejects.toBe(netErr);
  });
});

describe('matchesExpectedOrigin', () => {
  const fwdChannel = (chatId: number, messageId: number, pmMsgId = 10): Message =>
    ({
      message_id: pmMsgId,
      date: 0,
      chat: { id: OWNER_ID, type: 'private' },
      forward_origin: {
        type: 'channel',
        date: 100,
        chat: { id: chatId, type: 'channel', title: 'Chan' },
        message_id: messageId,
      },
    }) as Message;

  it('matches the exact forwarded channel post', () => {
    expect(matchesExpectedOrigin([fwdChannel(-100500, 42)], { channelId: -100500, channelMessageId: 42 })).toBe(true);
  });

  it('matches a forwarded album when one of its items carries the replied-to message_id', () => {
    const album = [fwdChannel(-100500, 41, 10), fwdChannel(-100500, 42, 11), fwdChannel(-100500, 43, 12)];
    expect(matchesExpectedOrigin(album, { channelId: -100500, channelMessageId: 42 })).toBe(true);
  });

  it('ignores unrelated forwards from another channel or another post, and non-forwarded messages', () => {
    const expected = { channelId: -100500, channelMessageId: 42 };
    expect(matchesExpectedOrigin([fwdChannel(-100999, 42)], expected)).toBe(false);
    expect(matchesExpectedOrigin([fwdChannel(-100500, 99)], expected)).toBe(false);
    expect(matchesExpectedOrigin([{ message_id: 1, date: 0, chat: { id: OWNER_ID, type: 'private' }, text: 'hi' } as Message], expected)).toBe(false);
  });

  it('matches user origins from supergroups by sender and date', () => {
    const ext: ExternalReplyInfo = {
      origin: { type: 'user', date: 555, sender_user: { id: 77, is_bot: false, first_name: 'A' } },
      chat: { id: -100700, type: 'supergroup', title: 'Group' },
      message_id: 9,
    };
    const { expected } = inspectExternalReply(ext);
    const matching = {
      message_id: 20,
      date: 600,
      chat: { id: OWNER_ID, type: 'private' },
      forward_origin: { type: 'user', date: 555, sender_user: { id: 77, is_bot: false, first_name: 'A' } },
    } as Message;
    expect(matchesExpectedOrigin([matching], expected)).toBe(true);
  });
});

describe('shouldInterceptExternalReply', () => {
  const withExt = {
    message_id: 1,
    date: 0,
    chat: { id: OWNER_ID, type: 'private' },
    text: 'reply',
    external_reply: channelExt(),
  } as Message;

  it('intercepts the owner replying to an external channel post', () => {
    expect(shouldInterceptExternalReply(OWNER_ID, OWNER_ID, withExt)).toBe(true);
  });

  it('does not intercept non-owner proposals so their review flow stays unchanged', () => {
    expect(shouldInterceptExternalReply(2002, OWNER_ID, withExt)).toBe(false);
  });

  it('does not intercept plain messages or external replies without a channel/group target', () => {
    const plain = { message_id: 2, date: 0, chat: { id: OWNER_ID, type: 'private' }, text: 'hi' } as Message;
    const privateHidden = {
      message_id: 3,
      date: 0,
      chat: { id: OWNER_ID, type: 'private' },
      text: 'hi',
      external_reply: { origin: { type: 'hidden_user', date: 0, sender_user_name: 'Anon' } },
    } as Message;
    expect(shouldInterceptExternalReply(OWNER_ID, OWNER_ID, plain)).toBe(false);
    expect(shouldInterceptExternalReply(OWNER_ID, OWNER_ID, privateHidden)).toBe(false);
  });
});

describe('buildForwardBeforeReply / buildReplyForwardInfo / stripExternalReply', () => {
  it('captures all album message IDs in ascending order when owner forwards an album', () => {
    const m2 = {
      message_id: 302,
      date: 0,
      chat: { id: OWNER_ID, type: 'private' },
      forward_origin: { type: 'channel', date: 0, chat: { id: -100500, type: 'channel', title: 'Album Ch' }, message_id: 42 },
    } as Message;
    const m1 = {
      message_id: 301,
      date: 0,
      chat: { id: OWNER_ID, type: 'private' },
      forward_origin: { type: 'channel', date: 0, chat: { id: -100500, type: 'channel', title: 'Album Ch' }, message_id: 41 },
    } as Message;
    const content = {
      type: 'media_group' as const,
      mediaGroup: [
        { type: 'photo' as const, fileId: 'f1' },
        { type: 'photo' as const, fileId: 'f2' },
      ],
    };

    const fwd = buildForwardBeforeReply([m2, m1], content);
    expect(fwd.chatId).toBe(OWNER_ID);
    expect(fwd.messageId).toBe(301);
    expect(fwd.mediaGroupMessageIds).toEqual([301, 302]);
    expect(toParentForwardInfo(fwd)).toEqual({
      chatId: OWNER_ID,
      messageId: 301,
      mediaGroupMessageIds: [301, 302],
      fromChannelId: -100500,
      fromChannelTitle: 'Album Ch',
    });
  });

  it('promotes external_reply quote to replyQuote and strips unreachable replyParameters', () => {
    const quote = { text: 'quoted part', position: 4 };
    const info = buildReplyForwardInfo({
      chatId: OWNER_ID,
      messageId: 88,
      replyParameters: { chatId: -100500, messageId: 42, quote },
    });
    expect(info).toEqual({
      chatId: OWNER_ID,
      messageId: 88,
      replyQuote: quote,
    });
  });

  it('drops replyParameters when publishing without the original', () => {
    const info = stripExternalReply({
      chatId: OWNER_ID,
      messageId: 88,
      replyParameters: { chatId: -100500, messageId: 42, quote: { text: 'q', position: 0 } },
    });
    expect(info).toEqual({ chatId: OWNER_ID, messageId: 88 });
  });
});
