import { describe, it, expect } from 'vitest';
import {
  EXT_REPLY_CALLBACK_PATTERN,
  EXT_REPLY_CANCEL,
  EXT_REPLY_SKIP,
  createExternalReplyDecisionKeyboard,
  externalReplyCallback,
} from '../external-reply-callbacks.js';

describe('external-reply callbacks', () => {
  it('round-trips skip and cancel callbacks and builds both decision buttons', () => {
    const kb = createExternalReplyDecisionKeyboard('sess123');
    const row = kb.inline_keyboard[0];
    expect(row).toHaveLength(2);
    expect(row[0]).toMatchObject({
      text: '➡️ Publish without original',
      callback_data: externalReplyCallback(EXT_REPLY_SKIP, 'sess123'),
    });
    expect(row[1]).toMatchObject({
      text: '❌ Cancel',
      callback_data: externalReplyCallback(EXT_REPLY_CANCEL, 'sess123'),
    });

    expect(EXT_REPLY_CALLBACK_PATTERN.exec(externalReplyCallback(EXT_REPLY_SKIP, 'sess123'))?.slice(1)).toEqual([
      'skip',
      'sess123',
    ]);
    expect(EXT_REPLY_CALLBACK_PATTERN.exec(externalReplyCallback(EXT_REPLY_CANCEL, 'sess123'))?.slice(1)).toEqual([
      'cancel',
      'sess123',
    ]);
  });
});
