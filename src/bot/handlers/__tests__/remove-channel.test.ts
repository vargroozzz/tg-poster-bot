import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context, InlineKeyboard } from 'grammy';
import {
  removeChannelCallback,
  REMOVE_CHANNEL_CONFIRM,
  REMOVE_CHANNEL_CANCEL,
} from '../../../shared/constants/remove-channel-callbacks.js';

type Handler = (ctx: Context) => Promise<void>;

const commandHandlers = new Map<string, Handler>();
const callbackHandlers: Array<{ trigger: string | RegExp; handler: Handler }> = [];

const findPostingChannel = vi.fn();
const removePostingChannel = vi.fn();
const countPendingByChannel = vi.fn();
const deleteChannelQueue = vi.fn();

const OWNER_ID = 111;
const OTHER_USER_ID = 222;

vi.mock('../../../config/index.js', () => ({
  config: {
    botToken: 'test-token',
    authorizedUserId: 111,
  },
}));

vi.mock('../../bot.js', () => ({
  bot: {
    api: {},
    command: (name: string, handler: Handler) => {
      commandHandlers.set(name, handler);
    },
    callbackQuery: (trigger: string | RegExp, handler: Handler) => {
      callbackHandlers.push({ trigger, handler });
    },
    drop: () => ({ on: () => ({ filter: vi.fn() }) }),
  },
}));

vi.mock('../../../core/preview/preview-generator.service.js', () => ({
  PreviewGeneratorService: class {},
}));

vi.mock('../../../core/preview/preview-sender.service.js', () => ({
  PreviewSenderService: class {},
  previewKeyboardFor: vi.fn(),
}));

vi.mock('../../../database/models/posting-channel.model.js', () => ({
  getActivePostingChannels: vi.fn(),
  addPostingChannel: vi.fn(),
  findPostingChannel,
  removePostingChannel,
}));

vi.mock('../../../database/repositories/scheduled-post.repository.js', () => ({
  ScheduledPostRepository: class {
    countPendingByChannel = countPendingByChannel;
  },
}));

vi.mock('../../../core/queue/queue.service.js', () => ({
  QueueService: class {
    deleteChannelQueue = deleteChannelQueue;
  },
}));

vi.mock('../../../services/scheduler.service.js', () => ({
  SchedulerService: class {},
}));

vi.mock('../../../database/repositories/channel-list.repository.js', () => ({
  ChannelListRepository: class {},
}));

await import('../command.handler.js');
const { registerRemoveChannel } = await import('../callbacks/remove-channel.js');
registerRemoveChannel();

function makeCommandCtx(match: string, userId = OWNER_ID) {
  const reply = vi.fn().mockResolvedValue(undefined);
  const ctx = {
    match,
    from: { id: userId },
    reply,
  } as unknown as Context;
  return { ctx, reply };
}

async function dispatchCallback(data: string, userId = OWNER_ID) {
  const answerCallbackQuery = vi.fn().mockResolvedValue(undefined);
  const editMessageText = vi.fn().mockResolvedValue(undefined);
  const reply = vi.fn().mockResolvedValue(undefined);

  const entry = callbackHandlers.find(({ trigger }) =>
    typeof trigger === 'string' ? trigger === data : trigger.test(data)
  );
  if (!entry) throw new Error(`No callback handler registered for ${data}`);

  const match =
    entry.trigger instanceof RegExp ? entry.trigger.exec(data) ?? undefined : data;

  const ctx = {
    match,
    from: { id: userId, username: userId === OWNER_ID ? 'owner' : 'stranger' },
    callbackQuery: { data },
    answerCallbackQuery,
    editMessageText,
    reply,
  } as unknown as Context;

  await entry.handler(ctx);
  return { answerCallbackQuery, editMessageText, reply };
}

describe('/removechannel command and callbacks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('D1: asks for confirmation and changes nothing when the channel has queued posts', async () => {
    const handler = commandHandlers.get('removechannel');
    if (!handler) throw new Error('removechannel handler not registered');

    findPostingChannel.mockResolvedValue({
      channelId: '-100123',
      channelTitle: 'News Channel',
    });
    countPendingByChannel.mockResolvedValue(3);

    const { ctx, reply } = makeCommandCtx('-100123');
    await handler(ctx);

    expect(removePostingChannel).not.toHaveBeenCalled();
    expect(deleteChannelQueue).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);

    const [text, options] = reply.mock.calls[0] as [string, { reply_markup?: InlineKeyboard }];
    expect(text).toContain('3 queued posts');
    expect(options?.reply_markup).toBeDefined();

    const buttons = options?.reply_markup?.inline_keyboard.flat();
    expect(buttons).toEqual([
      {
        text: 'Remove and delete its 3 queued posts',
        callback_data: removeChannelCallback(REMOVE_CHANNEL_CONFIRM, '-100123'),
      },
      {
        text: 'Cancel',
        callback_data: removeChannelCallback(REMOVE_CHANNEL_CANCEL, '-100123'),
      },
    ]);
  });

  it('D1: Cancel changes nothing and leaves channel and queue intact', async () => {
    findPostingChannel.mockResolvedValue({
      channelId: '-100123',
      channelTitle: 'News Channel',
    });

    const { editMessageText } = await dispatchCallback(
      removeChannelCallback(REMOVE_CHANNEL_CANCEL, '-100123')
    );

    expect(deleteChannelQueue).not.toHaveBeenCalled();
    expect(removePostingChannel).not.toHaveBeenCalled();
    expect(editMessageText).toHaveBeenCalledWith(
      expect.stringContaining('Cancelled')
    );
  });

  it('D2: Confirm deletes queued posts as they are now, removes the channel, and reports the real count', async () => {
    const callOrder: string[] = [];
    findPostingChannel.mockResolvedValue({
      channelId: '-100123',
      channelTitle: 'News Channel',
    });
    // Suppose 3 were queued when /removechannel ran, 1 published meanwhile -> 2 deleted,
    // plus 0 on the post-removal sweep.
    deleteChannelQueue
      .mockImplementationOnce(async () => {
        callOrder.push('deleteQueue');
        return 2;
      })
      .mockImplementationOnce(async () => {
        callOrder.push('sweepQueue');
        return 0;
      });
    removePostingChannel.mockImplementation(async () => {
      callOrder.push('removeChannel');
      return true;
    });

    const { editMessageText } = await dispatchCallback(
      removeChannelCallback(REMOVE_CHANNEL_CONFIRM, '-100123')
    );

    expect(callOrder).toEqual(['deleteQueue', 'removeChannel', 'sweepQueue']);
    expect(deleteChannelQueue).toHaveBeenCalledWith('-100123');
    expect(removePostingChannel).toHaveBeenCalledWith('-100123');
    expect(editMessageText).toHaveBeenCalledWith(
      '✅ Channel News Channel removed (2 queued posts deleted).'
    );
  });

  it('D2: includes a post scheduled between delete and removal in the reported count', async () => {
    findPostingChannel.mockResolvedValue({
      channelId: '-100123',
      channelTitle: 'News Channel',
    });
    deleteChannelQueue.mockResolvedValueOnce(2).mockResolvedValueOnce(1);
    removePostingChannel.mockResolvedValue(true);

    const { editMessageText } = await dispatchCallback(
      removeChannelCallback(REMOVE_CHANNEL_CONFIRM, '-100123')
    );

    expect(editMessageText).toHaveBeenCalledWith(
      '✅ Channel News Channel removed (3 queued posts deleted).'
    );
  });

  it('D2: leaves the channel visible if deleting queued posts fails halfway', async () => {
    findPostingChannel.mockResolvedValue({
      channelId: '-100123',
      channelTitle: 'News Channel',
    });
    deleteChannelQueue.mockRejectedValue(new Error('mongo down'));

    const { editMessageText } = await dispatchCallback(
      removeChannelCallback(REMOVE_CHANNEL_CONFIRM, '-100123')
    );

    expect(removePostingChannel).not.toHaveBeenCalled();
    expect(editMessageText).toHaveBeenCalledWith(expect.stringContaining('Error removing channel'));
  });

  it('D5: repeated or outdated confirm tap is harmless and says plainly the channel is already removed', async () => {
    findPostingChannel.mockResolvedValue(null);

    const { editMessageText } = await dispatchCallback(
      removeChannelCallback(REMOVE_CHANNEL_CONFIRM, '-100123')
    );

    expect(deleteChannelQueue).not.toHaveBeenCalled();
    expect(removePostingChannel).not.toHaveBeenCalled();
    expect(editMessageText).toHaveBeenCalledWith(
      expect.stringContaining('already removed')
    );
  });

  it('D5: non-owner cannot trigger confirm or cancel callbacks', async () => {
    findPostingChannel.mockResolvedValue({
      channelId: '-100123',
      channelTitle: 'News Channel',
    });

    for (const action of [REMOVE_CHANNEL_CONFIRM, REMOVE_CHANNEL_CANCEL] as const) {
      const { answerCallbackQuery, editMessageText } = await dispatchCallback(
        removeChannelCallback(action, '-100123'),
        OTHER_USER_ID
      );

      expect(answerCallbackQuery).toHaveBeenCalledWith(
        expect.objectContaining({ show_alert: true })
      );
      expect(editMessageText).not.toHaveBeenCalled();
      expect(deleteChannelQueue).not.toHaveBeenCalled();
      expect(removePostingChannel).not.toHaveBeenCalled();
    }
  });

  it('D6: removes a channel without queued posts immediately without asking', async () => {
    const handler = commandHandlers.get('removechannel');
    if (!handler) throw new Error('removechannel handler not registered');
    findPostingChannel.mockResolvedValue({
      channelId: '-100123',
      channelTitle: 'Empty Channel',
    });
    countPendingByChannel.mockResolvedValue(0);
    removePostingChannel.mockResolvedValue(true);

    const { ctx, reply } = makeCommandCtx('-100123');
    await handler(ctx);

    expect(removePostingChannel).toHaveBeenCalledWith('-100123');
    expect(deleteChannelQueue).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith('✅ Channel -100123 removed from posting channels.');
  });

  it('D6: reports not found when channel does not exist', async () => {
    const handler = commandHandlers.get('removechannel');
    if (!handler) throw new Error('removechannel handler not registered');
    findPostingChannel.mockResolvedValue(null);

    const { ctx, reply } = makeCommandCtx('-100999');
    await handler(ctx);

    expect(countPendingByChannel).not.toHaveBeenCalled();
    expect(removePostingChannel).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith('⚠️ Channel -100999 was not found in posting channels.');
  });
});
