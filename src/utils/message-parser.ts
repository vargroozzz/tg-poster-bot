import type { Message } from 'grammy/types';
import type { ForwardInfo, ReplyQuote, RichTextQuote } from '../types/message.types.js';
import { logger } from './logger.js';

const toReplyQuote = ({ text, position, entities, rich_texts }: RichTextQuote): ReplyQuote => ({
  text,
  position,
  ...(entities ? { entities } : {}),
  ...(rich_texts?.length ? { richTexts: rich_texts } : {}),
});

/** Extract reply-to parameters (and the quoted fragment, if any) from external_reply. */
function extractReplyParameters(message: Message): ForwardInfo['replyParameters'] {
  const ext = message.external_reply;
  const replied =
    ext?.chat && ext.message_id !== undefined ? { chatId: ext.chat.id, messageId: ext.message_id } : undefined;
  const origin =
    ext?.origin.type === 'channel' ? { chatId: ext.origin.chat.id, messageId: ext.origin.message_id } : undefined;
  // A copy in a private chat has no chat to name, only its origin.
  const target = replied ?? origin;
  if (!target) return undefined;
  const isCopy = !!origin && (origin.chatId !== target.chatId || origin.messageId !== target.messageId);
  return {
    ...target,
    ...(message.quote ? { quote: toReplyQuote(message.quote) } : {}),
    ...(isCopy ? { origin } : {}),
  };
}

export function parseForwardInfo(message: Message): ForwardInfo {
  const base: ForwardInfo = {
    messageId: message.message_id,
    chatId: message.chat.id,
  };

  // If not a forward, check for external_reply (cross-chat reply, Bot API 7.0).
  // In this case the message was written by the current user and they are quoting
  // a message from another chat.  external_reply.origin identifies the *quoted*
  // entity, NOT the author of the current message, so we must NOT populate
  // fromChannelId / fromUserId here — those would mislead attribution.
  // We only capture replyParameters so the post can be sent as a real reply.
  if (!message.forward_origin) {
    if (message.external_reply) {
      const replyParameters = extractReplyParameters(message);
      return { ...base, ...(replyParameters ? { replyParameters } : {}) };
    }

    logger.debug('Non-forwarded message, using original message info');
    // A quote-reply to one of the bot's own messages — on 💬 Add reply, that's the parent's text.
    return message.quote && message.reply_to_message
      ? { ...base, replyQuote: toReplyQuote(message.quote) }
      : base;
  }

  const origin = message.forward_origin;

  // For forwarded messages, also capture reply-to context from external_reply
  // so we can post as a real Telegram reply in the target channel.
  const replyParameters = extractReplyParameters(message);

  // Forwarded from a channel
  if (origin.type === 'channel') {
    const channelUsername = 'username' in origin.chat ? origin.chat.username : undefined;
    const result: ForwardInfo = {
      ...base,
      fromChannelId: origin.chat.id,
      fromChannelTitle: origin.chat.title,
      ...(channelUsername ? {
        fromChannelUsername: channelUsername,
        messageLink: `https://t.me/${channelUsername}/${origin.message_id}`,
      } : {}),
      ...(replyParameters ? { replyParameters } : {}),
    };
    logger.debug('Parsed channel forward:', {
      channelId: result.fromChannelId,
      channelTitle: result.fromChannelTitle,
      messageLink: result.messageLink,
    });
    return result;
  }

  // Forwarded from a user
  if (origin.type === 'user') {
    const result: ForwardInfo = {
      ...base,
      fromUserId: origin.sender_user.id,
      ...(origin.sender_user.username ? { fromUsername: origin.sender_user.username } : {}),
      ...(replyParameters ? { replyParameters } : {}),
    };
    logger.debug('Parsed user forward:', {
      userId: result.fromUserId,
      username: result.fromUsername,
    });
    return result;
  }

  // Forwarded from a hidden user — can't get user info
  logger.debug('Parsed hidden user forward');
  return { ...base, ...(replyParameters ? { replyParameters } : {}) };
}

/** A command the user typed (`/queue`), not content: a forwarded message that starts with one is content. */
export const isOwnCommand = (message: Message | undefined): boolean =>
  !!message && !message.forward_origin && message.entities?.[0]?.type === 'bot_command' && message.entities[0].offset === 0;
