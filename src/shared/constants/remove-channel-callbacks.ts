/** Callback prefix for /removechannel confirmation buttons. */
export const REMOVE_CHANNEL_PREFIX = 'rmch';

export const REMOVE_CHANNEL_CONFIRM = 'confirm';
export const REMOVE_CHANNEL_CANCEL = 'cancel';

type RemoveChannelAction = typeof REMOVE_CHANNEL_CONFIRM | typeof REMOVE_CHANNEL_CANCEL;

export const removeChannelCallback = (action: RemoveChannelAction, channelId: string): string =>
  `${REMOVE_CHANNEL_PREFIX}:${action}:${channelId}`;

/** Groups: [1] action ('confirm' | 'cancel'), [2] channelId (e.g. '-1001234567890'). */
export const REMOVE_CHANNEL_PATTERN = new RegExp(
  `^${REMOVE_CHANNEL_PREFIX}:(${REMOVE_CHANNEL_CONFIRM}|${REMOVE_CHANNEL_CANCEL}):(-?\\d+)$`
);
