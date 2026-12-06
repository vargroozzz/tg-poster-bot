import type { InlineKeyboardMarkup } from 'grammy/types';
import { isQueued, type IScheduledPost } from '../../database/models/scheduled-post.model.js';

/**
 * Whether the slot step applies: a parent that already went out (or failed) has no slot left to
 * share, so its reply can only take one of its own. A missing parent (deleted meanwhile) still
 * asks: the confirm then posts the reply on its own either way.
 */
export const offersSameSlot = (parent: Pick<IScheduledPost, 'status'> | null): boolean =>
  !parent || isQueued(parent);

export function createReplySlotKeyboard(sessionId: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: '📎 Same slot as parent', callback_data: `reply_slot:together:${sessionId}` },
        { text: '⏭ Next available slot', callback_data: `reply_slot:separated:${sessionId}` },
      ],
    ],
  };
}
