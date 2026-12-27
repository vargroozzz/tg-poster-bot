import mongoose from 'mongoose';
import { fromZonedTime } from 'date-fns-tz';
import { describe, expect, it } from 'vitest';
import type { PostOutline } from '../../../database/repositories/scheduled-post.repository.js';
import { buildQueueMap, isMapDate, mapDate, postTag, quarterOf, TAG_LENGTH, type QueueMapInput } from '../queue-map.js';

const CHANNEL = '-1001';
const kyiv = (time: string): Date => fromZonedTime(time, 'Europe/Kyiv');
const post = (time: Date, sameSlot = false, status: PostOutline['status'] = 'pending'): PostOutline => ({
  _id: new mongoose.Types.ObjectId(), scheduledTime: time, sameSlot, status,
});
const at = (time: string, sameSlot?: boolean, status?: PostOutline['status']) => post(kyiv(`2026-12-28T${time}:01`), sameSlot, status);
const build = (interval: number | undefined, posts: PostOutline[], over: Partial<QueueMapInput> = {}) =>
  buildQueueMap({
    channels: [{ channelId: CHANNEL, channelTitle: 'News', postInterval: interval }],
    channelId: CHANNEL,
    date: '20261228',
    posts,
    sleepWindow: null,
    now: kyiv('2026-12-27T12:00:00'),
    ...over,
  });
/** The cell a time of 28 December is in. */
const cell = (view: ReturnType<typeof build>, time: string) => view.k[(quarterOf(kyiv(`2026-12-28T${time}:01`)) - view.m) / view.s];

describe('queue map: a day', () => {
  it.each([[15, 96], [30, 48], [60, 24], [undefined, 48], [7, 48]])('interval %s has %i cells', (interval, count) => {
    const view = build(interval, []);
    expect(view.k).toBe('.'.repeat(count));
    expect(view.x).toBeUndefined();
  });

  it.each([15, 30, 60])('interval %i: filled, empty and sleep slots', (interval) => {
    const posts = [at('09:00'), at('10:00', false, 'waiting_parent'), at('11:00', false, 'publishing')];
    const view = build(interval, posts, { sleepWindow: { startHour: 1, endHour: 9 } });
    expect(['09:00', '10:00', '11:00'].map((time) => cell(view, time))).toEqual(['1', '1', '1']);
    // The window's first and last hour marks are slots, as the scheduler has it.
    expect(['01:00', '02:00', '08:00', '12:00'].map((time) => cell(view, time))).toEqual(['.', 's', 's', '.']);
    expect(view.k.replaceAll(/[^s]/g, '')).toHaveLength(8 * (60 / interval) - 1);
    expect(view.g).toBe(posts.map(postTag).join(''));
    expect(view.g).toHaveLength(3 * TAG_LENGTH);
  });

  it('shows a post in the sleep hours as a post', () => {
    expect(cell(build(30, [at('03:00')], { sleepWindow: { startHour: 1, endHour: 9 } }), '03:00')).toBe('1');
  });

  it('shows posts left off the grid by an interval change, in finer cells', () => {
    const half = build(60, [at('10:00'), at('10:30')]);
    expect([half.s, half.k.slice(20, 24)]).toEqual([30, '11._']);
    const quarter = build(60, [at('10:45')]);
    expect([quarter.s, quarter.k.slice(40, 44)]).toEqual([15, '.__1']);
  });

  it('shows a post at an odd minute in its quarter hour', () => {
    const view = build(30, [at('14:07')]);
    expect(cell(view, '14:00')).toBe('1');
  });

  it('counts a same-slot reply with its parent, and marks one alone as holding no slot', () => {
    const parent = at('10:00');
    const view = build(30, [parent, at('10:00', true), at('11:00', true, 'waiting_parent')]);
    expect(cell(view, '10:00')).toBe('2');
    expect(cell(view, '11:00')).toBe('a');
    expect(view.g.slice(0, TAG_LENGTH)).toBe(postTag(parent));
  });

  it('marks slots already gone, but keeps a post still waiting in one', () => {
    const view = build(60, [at('09:00')], { now: kyiv('2026-12-28T10:30:00') });
    expect(view.k).toBe('---------1-.............');
  });
});

describe('queue map: clock changes in Kyiv', () => {
  const sleepWindow = { startHour: 1, endHour: 5 };

  it('spring: 23 hours, no 03:00', () => {
    const now = kyiv('2027-03-27T12:00:00');
    const posts = [post(kyiv('2027-03-28T04:30:01'))];
    const view = build(30, posts, { date: '20270328', now, sleepWindow });
    expect(view.k).toHaveLength(46);
    expect(view.x).toEqual([180, 60]);
    // 00:00 00:30 01:00 | 01:30 02:00 02:30 04:00 | 04:30 the post | 05:00
    expect(view.k.slice(0, 9)).toBe('...ssss1.');
  });

  it('autumn: 25 hours, 03:00 twice, each with its own posts', () => {
    const now = kyiv('2026-10-24T12:00:00');
    const first = post(new Date('2026-10-25T00:30:01Z'));
    const second = post(new Date('2026-10-25T01:30:01Z'));
    const view = build(30, [first, second], { date: '20261025', now, sleepWindow });
    expect(view.k).toHaveLength(50);
    expect(view.x).toEqual([240, -60]);
    expect(view.k.slice(0, 13)).toBe('...ssss1s1ss.');
    expect(view.g).toBe(postTag(first) + postTag(second));
  });
});

describe('queue map: channels and days', () => {
  const channels = ['-1', '-2', '-3'].map((channelId) => ({ channelId, channelTitle: `Channel ${channelId}` }));

  it('names the neighbouring channels, going round', () => {
    expect(build(30, [], { channels, channelId: '-1' })).toMatchObject({ c: '-1', p: '-3', n: '-2', i: '1/3' });
    expect(build(30, [], { channels, channelId: '-3' })).toMatchObject({ c: '-3', p: '-2', n: '-1', i: '3/3' });
  });

  it('offers a week ahead, and further when posts are queued there', () => {
    expect(build(30, []).b).toEqual(['20261227', '20270103']);
    const far = [post(kyiv('2026-12-26T23:30:01')), post(kyiv('2027-02-01T00:00:01'))];
    expect(build(30, far).b).toEqual(['20261226', '20270201']);
  });

  it('keeps the day within them', () => {
    expect(build(30, [], { date: '20200101' }).d).toBe('20261227');
    expect(build(30, [], { date: '20990101' }).d).toBe('20270103');
  });

  it('uses Kyiv days', () => {
    expect(mapDate(new Date('2026-12-27T22:30:00Z'))).toBe('20261228');
    expect(['20261228', '20280229'].every(isMapDate)).toBe(true);
    expect(['20260229', '20261301', '20260100', '00000000'].some(isMapDate)).toBe(false);
  });
});
