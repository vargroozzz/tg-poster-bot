import { InlineKeyboard } from 'grammy';
import {
  removeChannelCallback,
  REMOVE_CHANNEL_CONFIRM,
  REMOVE_CHANNEL_CANCEL,
} from '../../shared/constants/remove-channel-callbacks.js';

export function createRemoveChannelConfirmKeyboard(
  channelId: string,
  queuedCount: number
): InlineKeyboard {
  const posts = queuedCount === 1 ? '1 queued post' : `${queuedCount} queued posts`;
  return new InlineKeyboard()
    .text(
      `Remove and delete its ${posts}`,
      removeChannelCallback(REMOVE_CHANNEL_CONFIRM, channelId)
    )
    .row()
    .text('Cancel', removeChannelCallback(REMOVE_CHANNEL_CANCEL, channelId));
}
