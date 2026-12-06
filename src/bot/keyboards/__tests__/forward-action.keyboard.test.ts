import { describe, it, expect } from 'vitest';
import { createForwardActionKeyboard } from '../forward-action.keyboard.js';

const callbacks = (isReply?: boolean, canHoldText?: boolean): string[] =>
  createForwardActionKeyboard(undefined, isReply, canHoldText).inline_keyboard.flat().map((b) =>
    'callback_data' in b ? b.callback_data ?? '' : ''
  );

describe('createForwardActionKeyboard', () => {
  it('offers Forward for a regular post', () => {
    expect(callbacks()).toEqual(['action:quick', 'action:transform', 'action:forward']);
  });

  it('drops Forward for a reply', () => {
    expect(callbacks(true)).toEqual(['action:quick', 'action:transform']);
  });

  it('drops Transform for content that cannot carry text', () => {
    expect(callbacks(false, false)).toEqual(['action:quick', 'action:forward']);
    expect(callbacks(true, false)).toEqual(['action:quick']);
  });
});
