import type { Message } from 'grammy/types';
import type { ForwardInfo, MessageContent, TextHandling, TransformAction } from '../../types/message.types.js';
import { ScheduledPostRepository } from '../../database/repositories/scheduled-post.repository.js';
import { WAITING_PARENT, type PostSlot } from '../../database/models/scheduled-post.model.js';
import { findNextAvailableSlot } from '../../utils/time-slots.js';
import { transformerService } from '../../services/transformer.service.js';
import { getUserNickname } from '../../database/models/user-nickname.model.js';

/** A message already in a channel that the post is published as a reply to. */
export interface ReplyTarget {
  replyToChannelId: string;
  replyToMessageId: number;
}

/**
 * What the post replies to, as stored fields. A reply to a queued parent is created waiting
 * for it, never as a plain pending post first: the parent could publish in between and miss it.
 */
const replyFields = (replyTo?: ReplyTarget, parentPostId?: string, sameSlot?: PostSlot) => ({
  ...replyTo,
  ...(parentPostId && { parentPostId, status: WAITING_PARENT }),
  ...(sameSlot && { sameSlot: true, slotPostId: sameSlot.slotPostId }),
});

/**
 * Where the post goes. sameSlot: a same-slot reply, which rides on that slot and holds none
 * (needs parentPostId). notBefore: a slot of its own, but none earlier than this.
 */
interface Placement {
  replyTo?: ReplyTarget;
  parentPostId?: string;
  sameSlot?: PostSlot;
  notBefore?: Date;
}

const slotFor = async (targetChannelId: string, { sameSlot, notBefore }: Placement): Promise<Date> =>
  sameSlot?.scheduledTime ?? (await findNextAvailableSlot(targetChannelId, notBefore));

/**
 * Service for scheduling posts
 * Consolidates duplicate scheduling logic from handlers
 */
export class PostSchedulerService {
  private repository: ScheduledPostRepository;

  constructor() {
    this.repository = new ScheduledPostRepository();
  }

  /**
   * Schedule a transformed post
   * Unified implementation that replaces duplicate functions in handlers
   */
  async scheduleTransformPost(params: {
    targetChannelId: string;
    originalMessage?: Message;
    forwardInfo: ForwardInfo;
    content: MessageContent;
    textHandling: TextHandling;
    selectedUserId?: number | null;
    customText?: string;
    textAbove?: boolean;
    spoilers?: boolean[];
  } & Placement): Promise<{ scheduledTime: Date; postId: string }> {
    const {
      targetChannelId,
      forwardInfo,
      content,
      textHandling,
      selectedUserId,
      customText,
      textAbove,
      spoilers,
      replyTo,
      parentPostId,
      sameSlot,
    } = params;

    const selectedNickname = selectedUserId ? await getUserNickname(selectedUserId) : null;

    const nextSlot = await slotFor(targetChannelId, params);

    const transformedContent = await transformerService.transformContent(
      content,
      forwardInfo,
      'transform',
      textHandling,
      selectedNickname,
      customText
    );

    const scheduledPost = await this.repository.create({
      scheduledTime: nextSlot,
      targetChannelId,
      status: 'pending',
      action: 'transform',
      originalForward: forwardInfo,
      content: transformedContent,
      rawContent: content,
      textHandling,
      selectedUserId: selectedUserId ?? null,
      customText,
      textAbove,
      spoilers,
      ...replyFields(replyTo, parentPostId, sameSlot),
      createdAt: new Date(),
    });

    return {
      scheduledTime: nextSlot,
      postId: scheduledPost._id.toString(),
    };
  }

  /**
   * Schedule a forward post (no transformation)
   */
  async scheduleForwardPost(params: {
    targetChannelId: string;
    originalMessage?: Message;
    forwardInfo: ForwardInfo;
    content: MessageContent;
  } & Placement): Promise<{ scheduledTime: Date; postId: string }> {
    const { targetChannelId, forwardInfo, content, replyTo, parentPostId, sameSlot } = params;

    const nextSlot = await slotFor(targetChannelId, params);

    const processedContent = {
      ...content,
      text: content.text ?? '',
    };

    const scheduledPost = await this.repository.create({
      scheduledTime: nextSlot,
      targetChannelId,
      status: 'pending',
      action: 'forward',
      originalForward: forwardInfo,
      content: processedContent,
      rawContent: content,
      textHandling: 'keep',
      selectedUserId: null,
      ...replyFields(replyTo, parentPostId, sameSlot),
      createdAt: new Date(),
    });

    return {
      scheduledTime: nextSlot,
      postId: scheduledPost._id.toString(),
    };
  }

  /**
   * Schedule an external-reply pair in a single slot: the original post as a normal forward
   * holding the slot, and the owner's post as its same-slot reply waiting on it.
   */
  async scheduleForwardAndReply(params: {
    targetChannelId: string;
    parentForwardInfo: ForwardInfo;
    parentContent: MessageContent;
    replyAction: TransformAction;
    replyOriginalMessage?: Message;
    replyForwardInfo: ForwardInfo;
    replyContent: MessageContent;
    textHandling: TextHandling;
    selectedUserId?: number | null;
    customText?: string;
    textAbove?: boolean;
    spoilers?: boolean[];
  }): Promise<{ scheduledTime: Date; forwardPostId: string; replyPostId: string }> {
    const { scheduledTime, postId: forwardPostId } = await this.scheduleForwardPost({
      targetChannelId: params.targetChannelId,
      forwardInfo: params.parentForwardInfo,
      content: params.parentContent,
    });

    const baseReplyParams = {
      targetChannelId: params.targetChannelId,
      originalMessage: params.replyOriginalMessage,
      forwardInfo: params.replyForwardInfo,
      content: params.replyContent,
      parentPostId: forwardPostId,
      sameSlot: { slotPostId: forwardPostId, scheduledTime },
    };

    let replyPostId: string;
    try {
      const result =
        params.replyAction === 'forward'
          ? await this.scheduleForwardPost(baseReplyParams)
          : await this.scheduleTransformPost({
              ...baseReplyParams,
              textHandling: params.textHandling,
              selectedUserId: params.selectedUserId,
              customText: params.customText,
              textAbove: params.textAbove,
              spoilers: params.spoilers,
            });
      replyPostId = result.postId;
    } catch (error) {
      // Don't leave an orphaned forward in the queue if scheduling its reply failed.
      await this.repository.deletePending(forwardPostId).catch(() => {});
      throw error;
    }

    // If the forward published before the reply was saved, settle it right away.
    await this.repository.settleRepliesOf(forwardPostId);

    return { scheduledTime, forwardPostId, replyPostId };
  }
}
