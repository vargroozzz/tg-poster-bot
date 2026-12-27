import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'grammy';
import type { InlineKeyboardMarkup } from 'grammy/types';
import { createChannelSelectKeyboard } from '../keyboards/channel-select.keyboard.js';
import { createForwardActionKeyboard } from '../keyboards/forward-action.keyboard.js';
import { createTextChoiceKeyboard } from '../keyboards/text-handling.keyboard.js';
import { createPreviewActionKeyboard, createAddReplyKeyboard } from '../keyboards/preview-action.keyboard.js';
import { createReplySlotKeyboard } from '../keyboards/reply-slot.keyboard.js';
import { createNicknameSelectKeyboard } from '../keyboards/nickname-select.keyboard.js';
import {
  createChannelIntervalListKeyboard,
  createChannelIntervalPickerKeyboard,
} from '../keyboards/interval.keyboard.js';
import { createQueueChannelSelectKeyboard } from '../keyboards/queue-channel-select.keyboard.js';
import { createQueueMapKeyboard } from '../keyboards/queue-map.keyboard.js';
import {
  createHourPickerKeyboard,
  createSleepConfirmKeyboard,
  createSleepDialKeyboard,
  createSleepStatusKeyboard,
} from '../keyboards/sleep.keyboard.js';
import { createRemoveChannelConfirmKeyboard } from '../keyboards/remove-channel.keyboard.js';
import { flowCallbacks } from '../keyboards/flow-callbacks.js';
import { createExternalReplyDecisionKeyboard } from '../../shared/constants/external-reply-callbacks.js';
import { queueDeleteCallback, QUEUE_BACK } from '../../shared/constants/queue-callbacks.js';
import { BATCH_SEPARATE, BATCH_TOGETHER } from '../../shared/constants/batch-callbacks.js';
import { createAuthGate } from '../auth-gate.js';

const OWNER_ID = 111;
const PROPOSER_ID = 222;
const ID = '507f1f77bcf86cd799439011';
const CHANNELS = [{ channelId: '-1001234567890' }, { channelId: '@some_channel' }];

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({ logger: { warn } }));
vi.mock('../../database/models/custom-text-preset.model.js', () => ({
  listCustomTextPresets: async () => [{ _id: '507f1f77bcf86cd799439011', label: 'Preset' }],
}));

const dataOf = (...keyboards: InlineKeyboardMarkup[]): string[] =>
  keyboards.flatMap((k) =>
    k.inline_keyboard.flat().flatMap((b) => ('callback_data' in b && b.callback_data ? [b.callback_data] : []))
  );

async function tap(data: string | undefined, userId: number) {
  const next = vi.fn().mockResolvedValue(undefined);
  const answerCallbackQuery = vi.fn().mockResolvedValue(true);
  const ctx = {
    from: { id: userId, username: 'someone' },
    callbackQuery: { data, message: { message_id: 5, chat: { id: userId } } },
    answerCallbackQuery,
  } as unknown as Context;
  await createAuthGate(OWNER_ID)(ctx, next);
  return { next, answerCallbackQuery };
}

const spoilers = [{ index: 0, on: false }, { index: 1, on: true }];

// Built from the real keyboards, so a changed callback encoding fails here.
const proposalCallbacks = [
  `${BATCH_TOGETHER}:${PROPOSER_ID}_10`,
  `${BATCH_SEPARATE}:${PROPOSER_ID}_10`,
  ...dataOf(
    createChannelSelectKeyboard(CHANNELS),
    createForwardActionKeyboard(),
    await createTextChoiceKeyboard(true, false),
    createPreviewActionKeyboard(ID, 'above', spoilers),
    createPreviewActionKeyboard(ID, 'below', spoilers, true)
  ),
];

const edit = flowCallbacks('edit', ID);
const ownerCallbacks = [
  'queue:noop',
  'queue:channels',
  `queue:preview:${ID}:-100123:1`,
  QUEUE_BACK,
  queueDeleteCallback(ID),
  queueDeleteCallback(ID, 'all'),
  ...dataOf(
    createQueueChannelSelectKeyboard(CHANNELS),
    createAddReplyKeyboard(ID),
    createChannelSelectKeyboard(CHANNELS, edit),
    createForwardActionKeyboard(edit),
    await createTextChoiceKeyboard(true, false, edit),
    createNicknameSelectKeyboard([{ userId: 1, nickname: 'a' }], edit),
    createNicknameSelectKeyboard([{ userId: 1, nickname: 'a' }]),
    createReplySlotKeyboard(ID),
    createExternalReplyDecisionKeyboard(ID),
    createQueueMapKeyboard(),
    createSleepDialKeyboard(),
    createSleepStatusKeyboard(true),
    createSleepStatusKeyboard(false),
    createHourPickerKeyboard('start'),
    createHourPickerKeyboard('end', 3),
    createSleepConfirmKeyboard(1, 7),
    createChannelIntervalListKeyboard(CHANNELS),
    createChannelIntervalPickerKeyboard('-100123', 30),
    createRemoveChannelConfirmKeyboard('-100123', 2)
  ),
];

const unknownCallbacks = ['brand_new:button', `preview:brandnew:${ID}`, 'action:brandnew', 'xaction:quick', '', undefined];

describe('auth gate: callbacks', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(proposalCallbacks)('lets a non-owner use the proposal callback %s', async (data) => {
    const { next, answerCallbackQuery } = await tap(data, PROPOSER_ID);
    expect(next).toHaveBeenCalledOnce();
    expect(answerCallbackQuery).not.toHaveBeenCalled();
  });

  it.each([...ownerCallbacks, ...unknownCallbacks])('refuses a non-owner the callback %s', async (data) => {
    const { next, answerCallbackQuery } = await tap(data, PROPOSER_ID);
    expect(next).not.toHaveBeenCalled();
    expect(answerCallbackQuery).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      `Unauthorized callback from user ${PROPOSER_ID} refused (chat ${PROPOSER_ID}, message 5)`
    );
  });

  it.each([...proposalCallbacks, ...ownerCallbacks, ...unknownCallbacks])(
    'passes the owner’s callback %s through',
    async (data) => {
      const { next, answerCallbackQuery } = await tap(data, OWNER_ID);
      expect(next).toHaveBeenCalledOnce();
      expect(answerCallbackQuery).not.toHaveBeenCalled();
    }
  );
});

describe('auth gate: messages', () => {
  const send = async (message: { text?: string; caption?: string }, userId: number) => {
    const next = vi.fn().mockResolvedValue(undefined);
    const reply = vi.fn().mockResolvedValue(undefined);
    await createAuthGate(OWNER_ID)({ from: { id: userId }, message, reply } as unknown as Context, next);
    return { next, reply };
  };

  it.each([{ text: '/queue' }, { caption: '/addchannel -100123' }])('refuses a non-owner %o', async (message) => {
    const { next, reply } = await send(message, PROPOSER_ID);
    expect(next).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledOnce();
  });

  it.each([{ text: '/setnickname Alex' }, { text: 'a post' }])('lets a non-owner send %o', async (message) => {
    expect((await send(message, PROPOSER_ID)).next).toHaveBeenCalledOnce();
  });

  it('lets the owner use any command', async () => {
    expect((await send({ text: '/queue' }, OWNER_ID)).next).toHaveBeenCalledOnce();
  });
});
