import { Api, GrammyError, HttpError } from 'grammy';
import type { IScheduledPost } from '../database/models/scheduled-post.model.js';
import {
  ScheduledPostRepository,
  PARENT_FAILED,
  STALE_CLAIM_ERROR,
} from '../database/repositories/scheduled-post.repository.js';
import { PostingChannel } from '../database/models/posting-channel.model.js';
import { channelLabel } from '../shared/helpers/channel.helper.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { formatSlotTime } from '../utils/time-slots.js';
import { PostPublisherService } from '../core/posting/post-publisher.service.js';

// 20 worker cycles of 30s: rides out a ~10 minute network outage before giving up.
export const MAX_PUBLISH_ATTEMPTS = 20;

export const WORKER_POLL_INTERVAL_MS = 30_000;

// Render overlaps old and new instances for 60s before SIGTERM + 30s default shutdown delay (90s total).
// 5 minutes clears deploy overlap and slow media uploads before declaring a claim abandoned.
export const STALE_CLAIM_MS = 5 * 60 * 1000;

// Render sends SIGKILL 30s after SIGTERM by default; 25s leaves room to close HTTP and MongoDB cleanly.
export const SHUTDOWN_TIMEOUT_MS = 25_000;

// Retries for persisting 'posted' after Telegram already accepted the message (never retries the send).
export const MARK_POSTED_RETRY_DELAYS_MS = [250, 1000, 2000] as const;

export interface PostWorkerOptions {
  staleClaimMs?: number;
  markPostedRetryDelaysMs?: readonly number[];
  shutdownTimeoutMs?: number;
}

// A network failure (HttpError), a rate limit or Telegram's own trouble (5xx); anything else it
// rejected for good.
export const isTransient = (error: unknown): boolean =>
  error instanceof HttpError || (error instanceof GrammyError && (error.error_code === 429 || error.error_code >= 500));

const delay = (ms: number): Promise<void> =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Background worker service for processing scheduled posts
 * Coordinates publishing via PostPublisherService
 */
export class PostWorkerService {
  private intervalId: NodeJS.Timeout | null = null;
  private activeCycle: Promise<void> | null = null;
  private stopping = false;
  private publisher: PostPublisherService;
  private repository = new ScheduledPostRepository();
  private staleClaimMs: number;
  private markPostedRetryDelaysMs: readonly number[];
  private shutdownTimeoutMs: number;

  constructor(private api: Api, options: PostWorkerOptions = {}) {
    this.publisher = new PostPublisherService(api);
    this.staleClaimMs = options.staleClaimMs ?? STALE_CLAIM_MS;
    this.markPostedRetryDelaysMs = options.markPostedRetryDelaysMs ?? MARK_POSTED_RETRY_DELAYS_MS;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  }

  /**
   * Start the background worker that checks for posts to publish
   */
  start() {
    if (this.intervalId) {
      logger.warn('Post worker already running');
      return;
    }

    this.stopping = false;
    logger.info('Starting post worker - checking every 30 seconds');

    // Run immediately
    this.processScheduledPosts().catch((error) => {
      logger.error('Error in initial post processing:', error);
    });

    // Then run every 30 seconds
    this.intervalId = setInterval(() => {
      this.processScheduledPosts().catch((error) => {
        logger.error('Error in post worker:', error);
      });
    }, WORKER_POLL_INTERVAL_MS);
  }

  /**
   * Stop the background worker, prevent new cycles/claims, and wait for the running cycle
   * to finish up to `timeoutMs`. Returns true if the cycle drained cleanly, false if timed out.
   */
  async stop(timeoutMs: number = this.shutdownTimeoutMs): Promise<boolean> {
    this.stopping = true;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    const inFlight = this.activeCycle;
    if (!inFlight) {
      logger.info('Post worker stopped');
      return true;
    }

    logger.info(`Waiting up to ${timeoutMs}ms for in-flight post publishing to finish...`);
    let timer: NodeJS.Timeout | undefined;
    let drained = false;
    try {
      drained = await Promise.race([
        inFlight.then(
          () => true,
          () => true
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (drained) {
      logger.info('Post worker stopped after finishing in-flight cycle');
    } else {
      logger.warn(`Post worker did not finish within ${timeoutMs}ms; continuing shutdown`);
    }
    return drained;
  }

  /**
   * Process stale claims, stuck replies, and pending posts whose time has arrived
   */
  private async processScheduledPosts(): Promise<void> {
    if (this.stopping || this.activeCycle) {
      if (this.activeCycle) {
        logger.debug('Previous processing still running, skipping this cycle');
      }
      return;
    }

    const cycle = this.runCycle().finally(() => {
      if (this.activeCycle === cycle) {
        this.activeCycle = null;
      }
    });
    this.activeCycle = cycle;
    await cycle;
  }

  private async runCycle(): Promise<void> {
    try {
      await this.sweepStaleClaims();
      if (this.stopping) return;

      await this.repairStuckReplies();
      if (this.stopping) return;

      const posts = await this.repository.findDuePosts(10);
      if (this.stopping) return;
      if (posts.length > 0) {
        logger.info(`Found ${posts.length} post(s) ready to publish`);
      }

      // Run different channels in parallel while preserving sorted order within each channel
      // (important when multiple due same-slot replies were repaired after a crash).
      const byChannel = posts.reduce((groups, post) => {
        const list = groups.get(post.targetChannelId) ?? [];
        groups.set(post.targetChannelId, [...list, post]);
        return groups;
      }, new Map<string, IScheduledPost[]>());

      // allSettled ensures a DB failure on one channel never short-circuits waiting for sibling sends.
      await Promise.allSettled(
        [...byChannel.values()].map((channelPosts) =>
          channelPosts.reduce(
            (previous, post) => previous.then(() => this.publishPost(post._id.toString())),
            Promise.resolve()
          )
        )
      );
    } catch (error) {
      logger.error('Error processing scheduled posts:', error);
    }
  }

  /**
   * Move abandoned `publishing` claims older than `staleClaimMs` to `failed` so they appear
   * in /failed and are never resent automatically. Fresh claims held by a live peer are left alone.
   */
  private async sweepStaleClaims(): Promise<void> {
    try {
      const cutoff = new Date(Date.now() - this.staleClaimMs);
      const stale = await this.repository.findStalePublishing(cutoff);
      for (const post of stale) {
        if (this.stopping) return;
        const transitioned = await this.repository.failStaleClaim(post, cutoff, STALE_CLAIM_ERROR);
        if (!transitioned) continue;
        logger.warn(`Marked stale publishing claim on post ${post._id} as failed`);
        await this.failReplies(post, STALE_CLAIM_ERROR, { interrupted: true });
      }
    } catch (error) {
      logger.error('Error sweeping stale publishing claims:', error);
    }
  }

  /**
   * Release or settle replies left in `waiting_parent` after a crash between updating their
   * parent and settling its replies.
   */
  private async repairStuckReplies(): Promise<void> {
    try {
      const repaired = await this.repository.repairStuckWaitingReplies();
      if (repaired > 0) {
        logger.info(`Repaired stuck waiting replies for ${repaired} parent post(s)`);
      }
    } catch (error) {
      logger.error('Error repairing stuck waiting replies:', error);
    }
  }

  /**
   * Atomically claim and publish a single post to Telegram
   */
  private async publishPost(postId: string): Promise<void> {
    try {
      if (this.stopping) return;

      const post = await this.repository.claimPost(postId, new Date());
      if (!post) return;

      logger.info(
        `Publishing ${post.content.type} post to ${post.targetChannelId} (scheduled for ${formatSlotTime(post.scheduledTime)})`
      );

      // Only a failed send fails or releases the post; what follows a sent post must never resend.
      const sent = await this.publisher.publish(post).catch(async (error: unknown) => {
        await this.handleSendFailure(post, error);
        return undefined;
      });
      if (sent === undefined) return;
      const messageId = sent;

      const recorded = await this.recordPostedWithRetry(post._id.toString(), messageId);
      if (!recorded) return;

      try {
        // Release the replies waiting for this post; the same-slot ones go out right after it.
        await this.repository.unblockSeparatedReplies(post._id.toString(), messageId, post.targetChannelId);
        if (this.stopping) return;
        const sameSlot = await this.repository.findDueSameSlotReplies(post._id.toString());
        await sameSlot.reduce(
          (previous, reply) => previous.then(() => this.publishPost(reply._id.toString())),
          Promise.resolve()
        );
      } catch (error) {
        logger.error(`Failed to release the replies of post ${post._id}:`, error);
      }
    } catch (error) {
      logger.error(`Unexpected error while publishing post ${postId}:`, error);
    }
  }

  private async handleSendFailure(post: IScheduledPost, error: unknown): Promise<void> {
    // grammy hides the network cause inside HttpError.error. Only its code: the cause's message
    // holds the request URL, which carries the bot token.
    const inner = error instanceof HttpError ? error.error : undefined;
    const cause = inner instanceof Error ? ` (${'code' in inner ? String(inner.code) : inner.name})` : '';
    const message = (error instanceof Error ? error.message : String(error)) + cause;
    const attemptCount = (post.retryMetadata?.attemptCount ?? 0) + 1;
    const postId = post._id.toString();

    const retryMetadata = {
      attemptCount,
      lastAttemptAt: new Date(),
      lastError: message,
    };

    if (isTransient(error) && attemptCount < MAX_PUBLISH_ATTEMPTS) {
      // Releases the claim back to pending so the next worker cycle (30s) tries again.
      logger.warn(`Post ${postId} hit a transient error (attempt ${attemptCount}), retrying: ${message}`);
      await this.repository.releaseClaimForRetry(postId, retryMetadata);
      return;
    }

    if (error instanceof HttpError) {
      logger.error(`Failed to publish post ${postId} after ${attemptCount} attempt(s): ${message}`);
    } else {
      logger.error(`Failed to publish post ${postId}${cause} after ${attemptCount} attempt(s):`, error);
    }
    const transitioned = await this.repository.markClaimFailed(post, message, retryMetadata);
    if (transitioned) {
      await this.failReplies(post, message);
    }
  }

  /**
   * Persist 'posted' after Telegram accepted the post, retrying transient DB errors without
   * ever re-sending. If all attempts fail, the post remains in 'publishing' so no worker
   * resends it and the stale-claim sweep later alerts the owner via /failed.
   */
  private async recordPostedWithRetry(postId: string, messageId: number): Promise<boolean> {
    const maxAttempts = this.markPostedRetryDelaysMs.length + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const updated = await this.repository.markClaimPosted(postId, messageId);
        if (!updated) {
          logger.warn(
            `Post ${postId} was published as message ${messageId}, but its publishing claim was no longer held`
          );
          return false;
        }
        logger.info(`Successfully published post ${postId} with message_id ${messageId}`);
        return true;
      } catch (error) {
        if (attempt < maxAttempts) {
          const delayMs = this.markPostedRetryDelaysMs[attempt - 1];
          logger.warn(
            `Post ${postId} was published as message ${messageId}, but recording it failed (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms:`,
            error
          );
          await delay(delayMs);
        } else {
          logger.error(
            `Post ${postId} was published as message ${messageId}, but recording it failed after ${maxAttempts} attempt(s); leaving claimed so it will not be resent:`,
            error
          );
        }
      }
    }
    return false;
  }

  // Replies waiting on a failed or interrupted post can never be sent automatically; fail them too and tell the owner.
  private async failReplies(post: IScheduledPost, error: string, { interrupted = false } = {}) {
    try {
      const failed = await this.repository.failWaitingReplies(post._id.toString(), PARENT_FAILED);
      // The label is a nicety: a failed lookup must not cost the owner the notice.
      const channel = await PostingChannel.findOne({ channelId: post.targetChannelId }).catch(() => null);
      const label = channelLabel(channel ?? { channelId: post.targetChannelId });
      const slot = formatSlotTime(post.scheduledTime);
      const headline = interrupted
        ? `⚠️ A post for ${label} scheduled for ${slot} was interrupted while publishing and may or may not have gone out. Check the channel before rescheduling.`
        : `⚠️ A post for ${label} scheduled for ${slot} failed to publish: ${error}`;
      await this.api.sendMessage(
        config.authorizedUserId,
        headline +
          (failed > 0 ? `\n${failed} ${failed === 1 ? 'reply' : 'replies'} waiting on it failed too.` : '') +
          '\nOpen /failed to schedule it again or delete it.'
      );
    } catch (notifyError) {
      logger.error(`Failed to settle replies of failed post ${post._id}:`, notifyError);
    }
  }
}
