import { Api, GrammyError } from 'grammy';
import type { IScheduledPost } from '../../database/models/scheduled-post.model.js';
import { MediaSenderService, toReplyParameters, type ReplyParams } from '../sending/media-sender.service.js';
import { withSpoilers } from '../sending/spoilers.js';
import { logger } from '../../utils/logger.js';

// Telegram rejects a quote it can't find in the replied-to message (e.g. the parent was edited
// after the reply was queued), or rich quote texts it won't take. Post without the quote rather
// than failing the post.
export const QUOTE_ERROR = /QUOTE|RICH_TEXT|rich text/i;

// The replied-to message is gone, or in a chat the bot isn't a member of: it can't reply to a post
// even in a public channel then. allow_sending_without_reply doesn't cover this, Telegram ignores
// it for a reply in another chat.
const REPLY_TARGET_ERROR =
  /message to be replied not found|repl(ied|y) message not found|REPLY_MESSAGE_ID_INVALID|chat not found|bot is not a member|bot was kicked/i;

// Only a 400 or 403 counts: Telegram refused the request, so nothing was sent and a retry can't
// post twice.
const isReplyTargetMissing = (error: unknown): error is GrammyError =>
  error instanceof GrammyError && [400, 403].includes(error.error_code) && REPLY_TARGET_ERROR.test(error.description);

/**
 * Service for publishing posts to Telegram
 * Extracted from PostWorkerService to handle only publishing logic
 */
export class PostPublisherService {
  private mediaSender: MediaSenderService;

  constructor(private api: Api) {
    this.mediaSender = new MediaSenderService(api);
  }

  /**
   * Publish a post to Telegram based on its content type
   * Returns the Telegram message ID of the published message
   */
  async publish(post: IScheduledPost): Promise<number> {
    return await this.publishTo(post, this.replyTargets(post));
  }

  /** Publish as a reply to the first target Telegram can find, or without a reply link if there is none. */
  private async publishTo(post: IScheduledPost, [target, ...others]: ReplyParams[]): Promise<number> {
    try {
      return await this.withQuoteFallback(!!target?.quote, (quoted) =>
        this.publishOnce(post, target && { ...target, quote: quoted ? target.quote : undefined })
      );
    } catch (error) {
      if (!(target && isReplyTargetMissing(error))) throw error;
      logger.warn(
        `Reply target of post ${post._id} not found (${error.description}), ${others.length > 0 ? 'trying its origin' : 'posting without the reply link'}`
      );
      return await this.publishTo(post, others);
    }
  }

  /** What this post can reply to, best first: the bot's own post, or else what a transformed source replied to. */
  private replyTargets(post: IScheduledPost): ReplyParams[] {
    if (post.replyToMessageId && post.replyToChannelId) {
      return [
        {
          messageId: post.replyToMessageId,
          chatId: parseInt(post.replyToChannelId, 10),
          quote: post.originalForward.replyQuote,
        },
      ];
    }
    const source = post.originalForward.replyParameters;
    // forwardMessage takes no reply_parameters, so a forward has only the bot's own reply link.
    // messageId is checked because Mongoose can give an unset nested object as {}.
    if (post.action === 'forward' || !source?.messageId) return [];
    const { chatId, messageId, quote, origin } = source;
    return [{ chatId, messageId, quote }, ...(origin?.messageId ? [{ chatId: origin.chatId, messageId: origin.messageId, quote }] : [])];
  }

  private async withQuoteFallback(hasQuote: boolean, send: (quoted: boolean) => Promise<number>): Promise<number> {
    try {
      return await send(hasQuote);
    } catch (error) {
      if (!(hasQuote && error instanceof Error && QUOTE_ERROR.test(error.message))) throw error;
      logger.warn(`Reply quote rejected (${error.message}), posting without it`);
      return await send(false);
    }
  }

  private async publishOnce(post: IScheduledPost, replyTo: ReplyParams | undefined): Promise<number> {
    // For 'forward' action, use forwardMessage to preserve "Forwarded from" attribution
    if (post.action === 'forward') {
      return await this.copyMessage(post, replyTo);
    }

    return await this.mediaSender.sendMessage(
      post.targetChannelId,
      withSpoilers(post.content, post.spoilers),
      replyTo,
      post.textAbove
    );
  }

  /**
   * Forward message using Telegram's forwardMessage(s) API
   * This preserves the "Forwarded from" attribution
   * For media groups, forwards all messages atomically to preserve the album
   */
  private async copyMessage(post: IScheduledPost, replyTo: ReplyParams | undefined): Promise<number> {
    if (!post.originalForward.chatId || !post.originalForward.messageId) {
      throw new Error('Missing chatId or messageId for forwardMessage');
    }

    // For reply chains or media groups, forward all messages atomically
    const replyChain = post.originalForward.replyChainMessageIds;
    const mediaGroup = post.originalForward.mediaGroupMessageIds;
    const bulkMessageIds =
      replyChain && replyChain.length > 1
        ? replyChain
        : mediaGroup && mediaGroup.length > 1
          ? mediaGroup
          : null;

    if (bulkMessageIds) {
      const result = await this.api.forwardMessages(
        post.targetChannelId,
        post.originalForward.chatId,
        bulkMessageIds
      );
      return result[0].message_id;
    }

    // If this is a separated reply, use copyMessage so reply_parameters can be passed.
    // forwardMessage does not support reply_parameters. Without its target it is still copied:
    // a forward would add a "Forwarded from" the owner never saw on it.
    if (post.replyToMessageId && post.replyToChannelId) {
      const result = await this.api.copyMessage(
        post.targetChannelId,
        post.originalForward.chatId,
        post.originalForward.messageId,
        replyTo ? { reply_parameters: toReplyParameters(replyTo) } : {}
      );
      return result.message_id;
    }

    // Single message forward
    const result = await this.api.forwardMessage(
      post.targetChannelId,
      post.originalForward.chatId,
      post.originalForward.messageId
    );

    return result.message_id;
  }
}
