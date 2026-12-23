import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GrammyError, type Api } from 'grammy';

vi.mock('../../config/index.js', () => ({ config: { authorizedUserId: 1 } }));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { PostWorkerService } = await import('../post-worker.service.js');
const { ScheduledPost } = await import('../../database/models/scheduled-post.model.js');
const { PostingChannel } = await import('../../database/models/posting-channel.model.js');
const { ScheduledPostRepository } = await import('../../database/repositories/scheduled-post.repository.js');

/** Runs one worker cycle over a due post whose send Telegram refuses with this code. */
const runCycle = async (errorCode: number) => {
  const updateOne = vi.fn().mockResolvedValue({});
  const post = {
    _id: 'p1',
    targetChannelId: '-1001111',
    scheduledTime: new Date('2026-01-01T12:00:01Z'),
    content: { type: 'text', text: 'hello' },
    action: 'transform',
    originalForward: { messageId: 1, chatId: 100 },
    updateOne,
  };
  vi.spyOn(ScheduledPost, 'find').mockReturnValue({ sort: () => ({ limit: async () => [post] }) } as never);
  const refused = new GrammyError('Call failed!', { ok: false, error_code: errorCode, description: 'refused' }, 'sendMessage', {});
  // The post itself is refused; the notice to the owner (chat 1) goes through.
  const sendMessage = vi.fn(async (chatId: number | string, _text: string) => {
    if (chatId !== 1) throw refused;
    return { message_id: 5 };
  });
  const worker = new PostWorkerService({ sendMessage } as unknown as Api);
  await Reflect.get(worker, 'processScheduledPosts').call(worker);
  return { updateOne, notices: sendMessage.mock.calls.filter(([chatId]) => chatId === 1).map(([, text]) => text) };
};

describe('PostWorkerService, a post Telegram refuses', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(ScheduledPostRepository.prototype, 'failWaitingReplies').mockResolvedValue(0);
  });

  it('fails it on a permanent error, and the notice names the channel and points to /failed', async () => {
    vi.spyOn(PostingChannel, 'findOne').mockResolvedValue({ channelId: '-1001111', channelTitle: 'My channel' });
    const { updateOne, notices } = await runCycle(400);
    expect(updateOne).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(notices).toEqual([expect.stringMatching(/A post for My channel scheduled for [\s\S]*\/failed/)]);
  });

  it('still sends the notice when the channel lookup fails', async () => {
    vi.spyOn(PostingChannel, 'findOne').mockRejectedValue(new Error('no database'));
    expect((await runCycle(400)).notices).toEqual([expect.stringContaining('-1001111')]);
  });

  it('leaves it pending on a Telegram 5xx', async () => {
    const { updateOne, notices } = await runCycle(502);
    expect(updateOne).toHaveBeenCalledTimes(1);
    expect(updateOne).toHaveBeenCalledWith({ retryMetadata: expect.objectContaining({ attemptCount: 1 }) });
    expect(notices).toEqual([]);
  });
});
