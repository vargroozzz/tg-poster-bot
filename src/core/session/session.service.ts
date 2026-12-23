import type { Message } from 'grammy/types';
import { SessionRepository } from '../../database/repositories/session.repository.js';
import type { ISession } from '../../database/models/session.model.js';
import type { IScheduledPost } from '../../database/models/scheduled-post.model.js';
import { SessionState } from '../../shared/constants/flow-states.js';
import { logger } from '../../utils/logger.js';

/**
 * What an edit session starts from: the post's own settings. Shared by createForEdit and
 * the preview's Back, which restarts an edit in place rather than blanking it.
 */
export const editSeed = (post: IScheduledPost): Partial<ISession> => ({
  editingPostId: post._id.toString(),
  editingOriginalChannelId: post.targetChannelId,
  editingOriginalScheduledTime: post.scheduledTime,
  editingRawContent: post.rawContent ?? post.content,
  editingOriginalForward: post.originalForward,
  // A separated reply or a reply to a published post; drops Forward from the action choice
  // (see forward-action.keyboard).
  isReply: !!post.parentPostId || !!post.replyToMessageId,
  // Lets the edit preview show the published post this one replies to.
  replyToChannelId: post.replyToChannelId,
  replyToMessageId: post.replyToMessageId,
  selectedChannel: post.targetChannelId,
  selectedAction: post.action,
  textHandling: post.textHandling,
  selectedUserId: post.selectedUserId,
  customText: post.customText,
  textAbove: post.textAbove,
  spoilers: post.spoilers,
});

/**
 * Service for managing user sessions
 * Replaces in-memory pendingForwards Map with database-backed storage
 */
export class SessionService {
  // Session TTL: 24 hours
  private static readonly SESSION_TTL_MS = 24 * 60 * 60 * 1000;

  constructor(private repository: SessionRepository) {}

  async create(userId: number, message: Message): Promise<ISession> {
    const expiresAt = new Date(Date.now() + SessionService.SESSION_TTL_MS);

    const session = await this.repository.create({
      userId,
      messageId: message.message_id,
      chatId: message.chat.id,
      state: SessionState.CHANNEL_SELECT,
      originalMessage: message,
      createdAt: new Date(),
      updatedAt: new Date(),
      expiresAt,
    } as Partial<ISession>);

    logger.debug(`Created session ${session._id} for user ${userId}, message ${message.message_id}`);
    return session;
  }

  /**
   * Create a session for editing an existing scheduled post.
   * No originalMessage — edit callbacks use sessionId directly.
   * messageId: 0 is a sentinel (Telegram IDs start at 1). /failed opens several edits at once,
   * so it passes its own non-positive ids (see FAILED_EDIT_MESSAGE_ID).
   */
  async createForEdit(userId: number, post: IScheduledPost, messageId = 0): Promise<ISession> {
    const expiresAt = new Date(Date.now() + SessionService.SESSION_TTL_MS);

    // Delete any existing edit session for this user to avoid unique-index conflict
    await this.repository.deleteMany({ userId, messageId });

    const session = await this.repository.create({
      userId,
      messageId,
      chatId: userId,
      state: SessionState.CHANNEL_SELECT,
      ...editSeed(post),
      createdAt: new Date(),
      updatedAt: new Date(),
      expiresAt,
    } as Partial<ISession>);

    logger.debug(`Created edit session ${session._id} for user ${userId}, post ${post._id}`);
    return session;
  }

  /**
   * Create a session waiting for the user to send reply content.
   * messageId: -1 is a sentinel — will be updated to the real message_id when content arrives.
   * The target is a queued parent post, or a post already published in a channel.
   * The sentinel defeats the findByMessage idempotency check, so callers check
   * replyStartedBy with the triggering update first; it is stored here for that.
   */
  async createForReply(
    userId: number,
    target: Pick<
      ISession,
      'replyParentPostId' | 'replyToChannelId' | 'replyToMessageId' | 'replyQuoteSourceId' | 'replyTriggerUpdateId'
    >
  ): Promise<ISession> {
    const expiresAt = new Date(Date.now() + SessionService.SESSION_TTL_MS);
    // Remove any existing reply sentinel session to avoid unique-index conflict
    await this.repository.deleteMany({ userId, messageId: -1 });

    const session = await this.repository.create({
      userId,
      messageId: -1,
      chatId: userId,
      state: SessionState.WAITING_FOR_REPLY_CONTENT,
      isReply: true,
      ...target,
      createdAt: new Date(),
      updatedAt: new Date(),
      expiresAt,
    } as Partial<ISession>);

    logger.debug(`Created reply session ${session._id} for user ${userId}, target ${JSON.stringify(target)}`);
    return session;
  }

  async findWaitingForReplyContent(userId: number): Promise<ISession | null> {
    return await this.repository.findWaitingForReplyContent(userId);
  }

  async findWaitingForOriginalForward(userId: number): Promise<ISession[]> {
    return await this.repository.findWaitingForOriginalForward(userId);
  }

  /**
   * Whether a live reply session was already started by this update (a redelivery).
   * ponytail: check-then-create, so two copies handled at the same instant both pass, and a
   * copy arriving after the session ended is let through. A unique index on
   * {userId, replyTriggerUpdateId} with create-first would close both if redeliveries overlap.
   */
  async replyStartedBy(userId: number, updateId: number): Promise<boolean> {
    return !!(await this.repository.findOne({ userId, replyTriggerUpdateId: updateId }));
  }

  async findByMessage(userId: number, messageId: number): Promise<ISession | null> {
    return await this.repository.findByUserAndMessage(userId, messageId);
  }

  async findById(sessionId: string): Promise<ISession | null> {
    return await this.repository.findById(sessionId);
  }

  async updateState(
    sessionId: string,
    newState: SessionState,
    updates: Partial<ISession>
  ): Promise<ISession | null> {
    const updated = await this.repository.updateState(sessionId, newState, updates);

    if (updated) {
      logger.debug(`Updated session ${sessionId} to state ${newState}`);
    }

    return updated;
  }

  async update(sessionId: string, updates: Partial<ISession>): Promise<ISession | null> {
    const session = await this.repository.findById(sessionId);
    if (!session) {
      return null;
    }

    return await this.repository.update(sessionId, {
      ...updates,
      updatedAt: new Date(),
    });
  }

  async complete(sessionId: string): Promise<void> {
    await this.repository.delete(sessionId);
    logger.debug(`Completed and deleted session ${sessionId}`);
  }

  /**
   * Find session waiting for custom text input
   */
  async findWaitingForCustomText(userId: number): Promise<ISession | null> {
    return await this.repository.findWaitingForCustomText(userId);
  }

  async cleanupExpired(): Promise<number> {
    const count = await this.repository.cleanupExpired();
    if (count > 0) {
      logger.info(`Cleaned up ${count} expired session(s)`);
    }
    return count;
  }

  async getActiveUserSessions(userId: number): Promise<ISession[]> {
    return await this.repository.findByUser(userId);
  }

  async countPendingProposals(userId: number): Promise<number> {
    return await this.repository.countPendingProposals(userId);
  }
}
