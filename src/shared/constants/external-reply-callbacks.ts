import type { InlineKeyboardMarkup } from 'grammy/types';

export const EXT_REPLY_SKIP = 'skip' as const;
export const EXT_REPLY_CANCEL = 'cancel' as const;

export const EXT_REPLY_CALLBACK_PATTERN = /^extreply:(skip|cancel):(.+)$/;

export const externalReplyCallback = (
  action: typeof EXT_REPLY_SKIP | typeof EXT_REPLY_CANCEL,
  sessionId: string
): string => `extreply:${action}:${sessionId}`;

export function createExternalReplyDecisionKeyboard(sessionId: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: '➡️ Publish without original', callback_data: externalReplyCallback(EXT_REPLY_SKIP, sessionId) },
        { text: '❌ Cancel', callback_data: externalReplyCallback(EXT_REPLY_CANCEL, sessionId) },
      ],
    ],
  };
}
