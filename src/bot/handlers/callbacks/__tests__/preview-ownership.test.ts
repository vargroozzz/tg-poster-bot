import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'grammy';
import { SessionState } from '../../../../shared/constants/flow-states.js';

type Handler = (ctx: Context) => Promise<void>;

const OWNER_ID = 111;
const PROPOSER_ID = 222;
const STRANGER_ID = 333;

const { callbackHandlers, sessionSvc } = vi.hoisted(() => ({
  callbackHandlers: [] as Array<{ trigger: string | RegExp; handler: (ctx: never) => Promise<void> }>,
  sessionSvc: { findById: vi.fn(), findByMessage: vi.fn(), complete: vi.fn(), update: vi.fn(), updateState: vi.fn() },
}));

vi.mock('../../../../config/index.js', () => ({ config: { botToken: 'test-token', authorizedUserId: 111 } }));
vi.mock('../../../bot.js', () => ({
  bot: {
    api: {},
    callbackQuery: (trigger: string | RegExp, handler: Handler) => {
      callbackHandlers.push({ trigger, handler });
    },
    drop: () => ({ on: () => ({ filter: vi.fn() }) }),
  },
}));
vi.mock('../../../../shared/di/container.js', () => ({ DIContainer: { resolve: () => sessionSvc } }));

const { registerScheduling } = await import('../scheduling.js');
registerScheduling();

async function tap(data: string, userId: number, message?: object) {
  const entry = callbackHandlers.find(({ trigger }) => trigger instanceof RegExp && trigger.test(data));
  if (!(entry?.trigger instanceof RegExp)) throw new Error(`No handler for ${data}`);
  const ctx = {
    match: entry.trigger.exec(data),
    from: { id: userId },
    callbackQuery: { data, message },
    editMessageText: vi.fn().mockResolvedValue(true),
    answerCallbackQuery: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
    reply: vi.fn().mockResolvedValue(undefined),
    api: { deleteMessage: vi.fn().mockResolvedValue(true), sendMessage: vi.fn().mockResolvedValue(undefined) },
  };
  await (entry.handler as Handler)(ctx as unknown as Context);
  return ctx;
}

describe('preview callbacks: whose session', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionSvc.findById.mockResolvedValue({ userId: PROPOSER_ID, state: SessionState.PREVIEW });
  });

  it.each(['schedule:s1', 'cancel:s1', 'back:s1', 'textpos:s1', 'spoilerall:s1', 'spoilermenu:s1', 'spoiler:s1:0'])(
    'answers but ignores preview:%s on another user’s session',
    async (action) => {
      const ctx = await tap(`preview:${action}`, STRANGER_ID);
      expect(ctx.answerCallbackQuery).toHaveBeenCalledOnce();
      expect(ctx.deleteMessage).not.toHaveBeenCalled();
      expect(ctx.reply).not.toHaveBeenCalled();
      expect(sessionSvc.complete).not.toHaveBeenCalled();
      expect(sessionSvc.update).not.toHaveBeenCalled();
      expect(sessionSvc.updateState).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['the proposer', PROPOSER_ID],
    ['the owner', OWNER_ID],
  ])('lets %s cancel the proposer’s session', async (_, userId) => {
    await tap('preview:cancel:s1', userId);
    expect(sessionSvc.complete).toHaveBeenCalledWith('s1');
  });

  it.each([
    ['edit', { editingPostId: 'p1' }],
    ['reply', { isReply: true, replyParentPostId: 'p1' }],
  ])('ignores a non-owner on their own %s session', async (_, fields) => {
    sessionSvc.findById.mockResolvedValue({ userId: PROPOSER_ID, state: SessionState.PREVIEW, ...fields });
    const ctx = await tap('preview:cancel:s1', PROPOSER_ID);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledOnce();
    expect(sessionSvc.complete).not.toHaveBeenCalled();
  });
});

describe('step callbacks without a session', () => {
  const prompt = { reply_to_message: { message_id: 1, from: { id: PROPOSER_ID } } };

  it.each([
    ['leaves the prompt alone for a stranger', STRANGER_ID, 0],
    ['tells its author it expired', PROPOSER_ID, 1],
    ['tells the owner it expired', OWNER_ID, 1],
  ])('%s', async (_, userId, edits) => {
    sessionSvc.findByMessage.mockResolvedValue(null);
    const ctx = await tap('select_channel:-100123', userId, prompt);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledOnce();
    expect(ctx.editMessageText).toHaveBeenCalledTimes(edits);
  });
});
