import { describe, it, expect } from 'vitest';
import { GrammyError, HttpError } from 'grammy';
import { failureText } from '../forward.handler.js';

describe('failureText', () => {
  it('names a network failure', () => {
    expect(failureText(new HttpError("Network request for 'sendMessage' failed!", new Error('reset')))).toMatch(/network error/);
  });

  it("names Telegram's refusal", () => {
    const refusal = new GrammyError('x', { ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 'sendMessage', {});
    expect(failureText(refusal)).toContain('Bad Request: chat not found');
  });

  it('keeps internal errors out of the reply', () => {
    expect(failureText(new Error('MongoServerSelectionError: host x'))).not.toContain('Mongo');
  });
});
