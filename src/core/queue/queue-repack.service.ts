import { addMinutes } from 'date-fns';
import { toZonedTime, fromZonedTime } from 'date-fns-tz';
import { ScheduledPost, QUEUED_STATUSES, HOLDS_SLOT } from '../../database/models/scheduled-post.model.js';
import { ScheduledPostRepository } from '../../database/repositories/scheduled-post.repository.js';
import { getPostInterval } from '../../utils/post-interval.js';
import { getSleepWindow, skipSleepWindow, type SleepWindow } from '../../utils/sleep-window.js';
import { calculateNextSlotForInterval } from '../../utils/time-slots.js';
import { config } from '../../config/index.js';
import { logger } from '../../utils/logger.js';

const TIMEZONE = config.timezone;

/**
 * Compute a sequence of `count` consecutive slot times starting at `firstSlot`,
 * each separated by `intervalMinutes`, respecting the sleep window.
 * Pure function — exported for unit testing.
 */
export function computeRepackSlots(
  count: number,
  firstSlot: Date,
  intervalMinutes: number,
  sleepWindow: SleepWindow | null
): Date[] {
  const slots: Date[] = [];
  let current = firstSlot;
  for (let i = 0; i < count; i++) {
    slots.push(current);
    const candidate = addMinutes(current, intervalMinutes);
    current = sleepWindow ? skipSleepWindow(candidate, sleepWindow) : candidate;
  }
  return slots;
}

export class QueueRepackService {
  private repository = new ScheduledPostRepository();

  async repackAll(): Promise<{ totalPosts: number; channelCount: number }> {
    const channelIds = (await ScheduledPost.distinct('targetChannelId', {
      status: { $in: QUEUED_STATUSES },
      ...HOLDS_SLOT,
    })) as string[];

    const counts = await Promise.all(
      channelIds.map((channelId) => this.repackChannel(channelId))
    );
    const totalPosts = counts.reduce((sum, n) => sum + n, 0);

    return { totalPosts, channelCount: channelIds.length };
  }

  async repackChannel(channelId: string): Promise<number> {
    const [posts, intervalMinutes, sleepWindow] = await Promise.all([
      this.repository.findSlotHoldersByChannel(channelId),
      getPostInterval(channelId),
      getSleepWindow(),
    ]);

    if (posts.length === 0) return 0;

    // Compute first slot from scratch rather than using findNextAvailableSlot,
    // because that function advances past the latest pending post — repack ignores
    // the existing schedule and starts fresh from now.
    const nowInTz = toZonedTime(new Date(), TIMEZONE);
    const firstSlotInTz = calculateNextSlotForInterval(nowInTz, intervalMinutes);
    const firstSlotUtc = fromZonedTime(firstSlotInTz, TIMEZONE);
    const firstSlot = sleepWindow ? skipSleepWindow(firstSlotUtc, sleepWindow) : firstSlotUtc;

    const newTimes = computeRepackSlots(posts.length, firstSlot, intervalMinutes, sleepWindow);

    // Update order avoids unique-index conflicts on (scheduledTime, targetChannelId):
    // posts moving later go last-to-first, then posts moving earlier go first-to-last;
    // posts whose time does not change are skipped. Because both old and new times are
    // strictly increasing, every target slot is guaranteed free when moved into.
    const later: number[] = [];
    const earlier: number[] = [];
    for (let i = 0; i < posts.length; i++) {
      const newMs = newTimes[i].getTime();
      const oldMs = posts[i].scheduledTime.getTime();
      if (newMs > oldMs) {
        later.push(i);
      } else if (newMs < oldMs) {
        earlier.push(i);
      }
    }

    for (let k = later.length - 1; k >= 0; k--) {
      const i = later[k];
      await this.repository.moveSlot(posts[i]._id.toString(), newTimes[i]);
    }
    for (const i of earlier) {
      await this.repository.moveSlot(posts[i]._id.toString(), newTimes[i]);
    }

    logger.info(
      `Repacked ${posts.length} posts for channel ${channelId} to ${intervalMinutes}-min intervals`
    );
    return posts.length;
  }
}
