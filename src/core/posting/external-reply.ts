import { Api, GrammyError } from 'grammy';
import type { ExternalReplyInfo, Message } from 'grammy/types';
import type { ForwardInfo, MessageContent } from '../../types/message.types.js';
import { parseForwardInfo } from '../../utils/message-parser.js';

const MEMBER_STATUSES = new Set(['creator', 'administrator', 'member']);

// Telegram refuses forwarding when the source chat restricts saving/forwarding content.
export const FORWARD_PROTECTED = /can't be forwarded|FORWARDS?_RESTRICTED/i;

/** Where the original post to forward before a reply lives, ready for forwardMessage(s). */
export interface ForwardBeforeReply {
  chatId: number;
  messageId: number;
  mediaGroupMessageIds?: number[];
  content: MessageContent;
  fromChannelId?: number;
  fromChannelUsername?: string;
  fromChannelTitle?: string;
  messageLink?: string;
}

/** Identity of the external message we expect the owner to forward, so unrelated forwards aren't captured. */
export interface ExpectedExternalOrigin {
  channelId?: number;
  channelMessageId?: number;
  channelTitle?: string;
  senderUserId?: number;
  senderChatId?: number;
  hiddenSenderName?: string;
  date?: number;
}

export type ExternalReplyResolution =
  | { kind: 'real_reply' }
  | { kind: 'direct_forward'; forward: ForwardBeforeReply }
  | { kind: 'protected'; channelTitle?: string }
  | { kind: 'need_forward'; expected: ExpectedExternalOrigin; channelTitle?: string };

interface ExternalTargetInfo {
  replyChatIds: number[];
  forwardUsername?: string;
  forwardMessageId?: number;
  channelTitle?: string;
  expected: ExpectedExternalOrigin;
}

const chatUsername = (chat: { username?: string } | undefined): string | undefined =>
  chat && 'username' in chat ? chat.username : undefined;

const chatTitle = (chat: { title?: string } | undefined): string | undefined =>
  chat && 'title' in chat ? chat.title : undefined;

/** Extract reply-membership chats, optional public @username probe target, and expected origin identity. */
export function inspectExternalReply(ext: ExternalReplyInfo): ExternalTargetInfo {
  const originChannel = ext.origin.type === 'channel' ? ext.origin : undefined;
  const repliedChatId = ext.chat && ext.message_id !== undefined ? ext.chat.id : undefined;
  const originChatId = originChannel?.chat.id;

  const replyChatIds = [repliedChatId, originChatId].filter(
    (id, index, all): id is number => id !== undefined && all.indexOf(id) === index
  );

  // Prefer the original channel post over a discussion-group copy when probing or displaying.
  const forwardChat = originChannel?.chat ?? ext.chat;
  const forwardMessageId = originChannel?.message_id ?? ext.message_id;
  const channelTitle = chatTitle(originChannel?.chat) ?? chatTitle(ext.chat);

  const expected: ExpectedExternalOrigin =
    ext.origin.type === 'channel'
      ? {
          channelId: ext.origin.chat.id,
          channelMessageId: ext.origin.message_id,
          ...(channelTitle ? { channelTitle } : {}),
        }
      : ext.origin.type === 'user'
        ? { senderUserId: ext.origin.sender_user.id, date: ext.origin.date, ...(channelTitle ? { channelTitle } : {}) }
        : ext.origin.type === 'chat'
          ? { senderChatId: ext.origin.sender_chat.id, date: ext.origin.date, ...(channelTitle ? { channelTitle } : {}) }
          : {
              hiddenSenderName: ext.origin.sender_user_name,
              date: ext.origin.date,
              ...(channelTitle ? { channelTitle } : {}),
            };

  return {
    replyChatIds,
    forwardUsername: chatUsername(forwardChat),
    forwardMessageId,
    channelTitle,
    expected,
  };
}

/** Whether a forwarded message (or album) matches the external post the owner was asked to forward. */
export function matchesExpectedOrigin(
  messages: readonly Message[],
  expected: ExpectedExternalOrigin
): boolean {
  return messages.some((msg) => {
    const origin = msg.forward_origin;
    if (!origin) return false;
    if (expected.channelId !== undefined) {
      return (
        origin.type === 'channel' &&
        origin.chat.id === expected.channelId &&
        (expected.channelMessageId === undefined || origin.message_id === expected.channelMessageId)
      );
    }
    if (expected.senderUserId !== undefined) {
      return (
        origin.type === 'user' &&
        origin.sender_user.id === expected.senderUserId &&
        (expected.date === undefined || origin.date === expected.date)
      );
    }
    if (expected.senderChatId !== undefined) {
      return (
        origin.type === 'chat' &&
        origin.sender_chat.id === expected.senderChatId &&
        (expected.date === undefined || origin.date === expected.date)
      );
    }
    if (expected.hiddenSenderName !== undefined) {
      return (
        origin.type === 'hidden_user' &&
        origin.sender_user_name === expected.hiddenSenderName &&
        (expected.date === undefined || origin.date === expected.date)
      );
    }
    return false;
  });
}

/** Build the stored forward descriptor from one forwarded message or an album in the owner's PM. */
export function buildForwardBeforeReply(
  messages: readonly Message[],
  content: MessageContent
): ForwardBeforeReply {
  const sorted = messages.toSorted((a, b) => a.message_id - b.message_id);
  const primary = sorted[0];
  const info = parseForwardInfo(primary);
  return {
    chatId: primary.chat.id,
    messageId: primary.message_id,
    ...(sorted.length > 1 ? { mediaGroupMessageIds: sorted.map((m) => m.message_id) } : {}),
    content,
    ...(info.fromChannelId !== undefined ? { fromChannelId: info.fromChannelId } : {}),
    ...(info.fromChannelUsername ? { fromChannelUsername: info.fromChannelUsername } : {}),
    ...(info.fromChannelTitle ? { fromChannelTitle: info.fromChannelTitle } : {}),
    ...(info.messageLink ? { messageLink: info.messageLink } : {}),
  };
}

/** Convert a ForwardBeforeReply into the parent post's originalForward payload. */
export function toParentForwardInfo(orig: ForwardBeforeReply): ForwardInfo {
  return {
    chatId: orig.chatId,
    messageId: orig.messageId,
    ...(orig.mediaGroupMessageIds ? { mediaGroupMessageIds: orig.mediaGroupMessageIds } : {}),
    ...(orig.fromChannelId !== undefined ? { fromChannelId: orig.fromChannelId } : {}),
    ...(orig.fromChannelUsername ? { fromChannelUsername: orig.fromChannelUsername } : {}),
    ...(orig.fromChannelTitle ? { fromChannelTitle: orig.fromChannelTitle } : {}),
    ...(orig.messageLink ? { messageLink: orig.messageLink } : {}),
  };
}

/**
 * Prepare the child reply's ForwardInfo for scheduling under a forwarded parent:
 * promote any external_reply quote to replyQuote (what PostPublisherService reads for
 * replies with replyToMessageId) and drop the unreachable external replyParameters.
 */
export function buildReplyForwardInfo(forwardInfo: ForwardInfo): ForwardInfo {
  const { replyParameters, ...rest } = forwardInfo;
  const quote = replyParameters?.quote ?? forwardInfo.replyQuote;
  return {
    ...rest,
    ...(quote ? { replyQuote: quote } : {}),
  };
}

/** Drop external replyParameters when the owner explicitly chose to publish without the original. */
export function stripExternalReply(forwardInfo: ForwardInfo): ForwardInfo {
  return Object.fromEntries(
    Object.entries(forwardInfo).filter(([key]) => key !== 'replyParameters')
  ) as ForwardInfo;
}

/** Whether the bot is currently a member/admin of `chatId` (required by Telegram for cross-chat replies). */
async function isBotInChat(api: Api, botId: number, chatId: number): Promise<boolean> {
  try {
    const member = await api.getChatMember(chatId, botId);
    return member.status === 'restricted' ? member.is_member : MEMBER_STATUSES.has(member.status);
  } catch (error) {
    // 400/403 means chat not found, member list inaccessible, or bot kicked/not a member.
    // Let transient errors (e.g. HttpError network failures) propagate so we don't misclassify.
    if (error instanceof GrammyError && [400, 403].includes(error.error_code)) {
      return false;
    }
    throw error;
  }
}

/**
 * Whether this incoming message should go through external-reply reachability resolution.
 * Owner-only: non-owner proposals keep their existing handoff & review flow unchanged.
 */
export function shouldInterceptExternalReply(
  userId: number | undefined,
  ownerId: number,
  message: Message
): boolean {
  return (
    userId === ownerId &&
    !!message.external_reply &&
    !!parseForwardInfo(message).replyParameters
  );
}

/**
 * Decide how to handle an owner's external_reply before scheduling:
 * 1. If the bot is a member of the replied-to chat (or its channel origin), keep a real reply.
 * 2. Otherwise, if the target has a public @username, probe forwardMessage into the owner's PM:
 *    if Telegram allows it, we already have the forward copy with 0 extra taps;
 *    if Telegram reports protected content, tell the owner before scheduling.
 * 3. Otherwise ask the owner to forward the original post here (or publish without it).
 */
export async function resolveExternalReply(
  api: Api,
  botId: number,
  ownerId: number,
  ext: ExternalReplyInfo,
  extractContent: (message: Message) => MessageContent | null
): Promise<ExternalReplyResolution> {
  const info = inspectExternalReply(ext);
  if (info.replyChatIds.length === 0) return { kind: 'real_reply' };

  const memberships = await Promise.all(
    info.replyChatIds.map((chatId) => isBotInChat(api, botId, chatId))
  );
  if (memberships.some(Boolean)) {
    return { kind: 'real_reply' };
  }

  // Probe public @username forwarding directly into the owner's PM.
  if (info.forwardUsername && info.forwardMessageId !== undefined) {
    try {
      const forwarded = await api.forwardMessage(
        ownerId,
        `@${info.forwardUsername}`,
        info.forwardMessageId
      );
      const content = extractContent(forwarded) ?? { type: 'text', text: '' };
      return {
        kind: 'direct_forward',
        forward: buildForwardBeforeReply([forwarded], content),
      };
    } catch (error) {
      if (error instanceof GrammyError && [400, 403].includes(error.error_code)) {
        if (FORWARD_PROTECTED.test(error.description)) {
          return { kind: 'protected', channelTitle: info.channelTitle };
        }
        // Telegram returns 400 MESSAGE_NOT_FOUND both when the bot lacks access (have_message_access)
        // and when a message is gone — fall through to asking the owner to forward it.
      } else {
        throw error;
      }
    }
  }

  return {
    kind: 'need_forward',
    expected: info.expected,
    channelTitle: info.channelTitle,
  };
}
