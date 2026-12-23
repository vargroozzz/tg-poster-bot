import { describe, it, expect } from 'vitest';
import { offersSameSlot } from '../reply-slot.keyboard.js';

describe('offersSameSlot', () => {
  it('asks for a parent still in the queue', () => {
    expect(offersSameSlot({ status: 'pending' })).toBe(true);
    expect(offersSameSlot({ status: 'waiting_parent' })).toBe(true);
  });

  it('skips the step once the parent is publishing or has gone out: it has no slot left to share', () => {
    expect(offersSameSlot({ status: 'publishing' })).toBe(false);
    expect(offersSameSlot({ status: 'posted' })).toBe(false);
    expect(offersSameSlot({ status: 'failed' })).toBe(false);
  });

  it('still asks when the parent is gone (the confirm posts the reply on its own)', () => {
    expect(offersSameSlot(null)).toBe(true);
  });
});
