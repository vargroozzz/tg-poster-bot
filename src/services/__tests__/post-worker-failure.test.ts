import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GrammyError, type Api } from 'grammy';

vi.mock('../../config/index.js', () => ({ config: { authorizedUserId: 1 } }));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { PostWorkerService } = await import('../post-worker.service.js');
const { PostingChannel } = await import('../../database/models/posting-channel.model.js');
const { ScheduledPostRepository } = await import('../../database/repositories/scheduled-post.repository.js');

/** Runs one worker cycle over a due post whose send Telegram refuses with this code. */
const runCycle = async (errorCode: number) => {
  const post = {
    _id: 'p1',
    targetChannelId: '-1001111',
    scheduledTime: new Date('2026-01-01T12:00:01Z'),
    status: 'pending',
    sameSlot: false,
    content: { type: 'text', text: 'hello' },
    action: 'transform',
    originalForward: { messageId: 1, chatId: 100 },
  };
  vi.spyOn(ScheduledPostRepository.prototype, 'findStalePublishing').mockResolvedValue([]);
  vi.spyOn(ScheduledPostRepository.prototype, 'repairStuckWaitingReplies').mockResolvedValue(0);
  vi.spyOn(ScheduledPostRepository.prototype, 'findDuePosts').mockResolvedValue([post as never]);
  vi.spyOn(ScheduledPostRepository.prototype, 'claimPost').mockResolvedValue({ ...post, status: 'publishing' } as never);
  const releaseClaimForRetry = vi.spyOn(ScheduledPostRepository.prototype, 'releaseClaimForRetry').mockResolvedValue(true);
  const markClaimFailed = vi.spyOn(ScheduledPostRepository.prototype, 'markClaimFailed').mockResolvedValue(true);
  const refused = new GrammyError('Call failed!', { ok: false, error_code: errorCode, description: 'refused' }, 'sendMessage', {});
  // The post itself is refused; the notice to the owner (chat 1) goes through.
  const sendMessage = vi.fn(async (chatId: number | string, _text: string) => {
    if (chatId !== 1) throw refused;
    return { message_id: 5 };
  });
  const worker = new PostWorkerService({ sendMessage } as unknown as Api);
  await Reflect.get(worker, 'processScheduledPosts').call(worker);
  return {
    releaseClaimForRetry,
    markClaimFailed,
    notices: sendMessage.mock.calls.filter(([chatId]) => chatId === 1).map(([, text]) => text),
  };
};

describe('PostWorkerService, a post Telegram refuses', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(ScheduledPostRepository.prototype, 'failWaitingReplies').mockResolvedValue(0);
  });

  it('fails it on a permanent error, and the notice names the channel and points to /failed', async () => {
    vi.spyOn(PostingChannel, 'findOne').mockResolvedValue({ channelId: '-1001111', channelTitle: 'My channel' });
    const { markClaimFailed, releaseClaimForRetry, notices } = await runCycle(400);
    expect(markClaimFailed).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'p1' }),
      expect.any(String),
      expect.objectContaining({ attemptCount: 1 })
    );
    expect(releaseClaimForRetry).not.toHaveBeenCalled();
    expect(notices).toEqual([expect.stringMatching(/A post for My channel scheduled for [\s\S]*\/failed/)]);
  });

  it('still sends the notice when the channel lookup fails', async () => {
    vi.spyOn(PostingChannel, 'findOne').mockRejectedValue(new Error('no database'));
    expect((await runCycle(400)).notices).toEqual([expect.stringContaining('-1001111')]);
  });

  it('releases the claim back to pending on a Telegram 5xx', async () => {
    const { releaseClaimForRetry, markClaimFailed, notices } = await runCycle(502);
    expect(releaseClaimForRetry).toHaveBeenCalledTimes(1);
    expect(releaseClaimForRetry).toHaveBeenCalledWith('p1', expect.objectContaining({ attemptCount: 1 }));
    expect(markClaimFailed).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });
});
