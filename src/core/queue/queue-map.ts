import { addDays, addMinutes, format, isValid, parse } from 'date-fns';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { config } from '../../config/index.js';
import type { PostOutline } from '../../database/repositories/scheduled-post.repository.js';
import { channelLabel, type ChannelLike } from '../../shared/helpers/channel.helper.js';
import { toPostInterval, VALID_INTERVALS } from '../../utils/post-interval.js';
import { skipSleepWindow, type SleepWindow } from '../../utils/sleep-window.js';

const DATE_FORMAT = 'yyyyMMdd';
const DAYS_AHEAD = 7;
const FINEST_STEP = 15;
const MINUTE_MS = 60_000;
const MAX_TITLE_LENGTH = 40;

/** A cell with no queued post. One with posts is their number: a digit, or a letter when none holds the slot. */
export const CELL = { empty: '.', sleep: 's', past: '-', offGrid: '_' } as const;

export type MapChannel = ChannelLike & { postInterval?: number | null };

export interface QueueMapInput {
  /** At least one. */
  channels: MapChannel[];
  channelId: string;
  date: string;
  posts: PostOutline[];
  sleepWindow: SleepWindow | null;
  now: Date;
}

/** One channel's day, as the page gets it. The keys are short because an answer holds 1024 bytes. */
export interface QueueMapView {
  /** Channel id, its title, the ids of the channels before and after it, and its place among them. */
  c: string;
  t: string;
  p: string;
  n: string;
  i: string;
  /** The day shown, today, and the first and last days to offer. */
  d: string;
  a: string;
  b: [string, string];
  /** Minutes per cell, and the first cell's time in minutes since the epoch. */
  s: number;
  m: number;
  /** On a clock-change day: the minutes into the day it happens at, and by how many the clock moves. */
  x?: [number, number];
  /** The cells, one character each. */
  k: string;
  /** A tag of TAG_LENGTH characters for each cell with posts, in order. */
  g: string;
  /** Queued posts in the channel, all days. */
  q: number;
}

export const TAG_LENGTH = 4;

/** The counter at the end of the ObjectId: the whole id is too long to send for every cell. */
export const postTag = (post: Pick<PostOutline, '_id'>): string =>
  Buffer.from(post._id.toString().slice(-6), 'hex').toString('base64url');

/** The Kyiv day a moment falls on, as the map names days. */
export const mapDate = (time: Date): string => formatInTimeZone(time, config.timezone, DATE_FORMAT);

export function isMapDate(date: string): boolean {
  const parsed = parse(date, DATE_FORMAT, new Date(0));
  return isValid(parsed) && format(parsed, DATE_FORMAT) === date;
}

const shiftDate = (date: string, days: number): string =>
  format(addDays(parse(date, DATE_FORMAT, new Date(0)), days), DATE_FORMAT);

const startOfMapDate = (date: string): Date =>
  fromZonedTime(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T00:00:00`, config.timezone);

/** The start of the quarter hour a post goes out in, in minutes since the epoch: every cell starts on one. */
export const quarterOf = (time: Date): number =>
  Math.floor(time.getTime() / MINUTE_MS / FINEST_STEP) * FINEST_STEP;

const clamp = (date: string, [first, last]: [string, string]): string =>
  date < first ? first : date > last ? last : date;

const cellOf = (count: number, holdsSlot: boolean): string => {
  const shown = Math.min(count, 9);
  return holdsSlot ? String(shown) : String.fromCharCode('a'.charCodeAt(0) + shown - 1);
};

export function buildQueueMap({ channels, channelId, date, posts, sleepWindow, now }: QueueMapInput): QueueMapView {
  const index = Math.max(0, channels.findIndex((channel) => channel.channelId === channelId));
  const channel = channels[index];
  const interval = toPostInterval(channel.postInterval);

  const today = mapDate(now);
  const queuedDates = posts.map((post) => mapDate(post.scheduledTime));
  const bounds: [string, string] = [
    [today, ...queuedDates].toSorted()[0],
    [shiftDate(today, DAYS_AHEAD), ...queuedDates].toSorted().at(-1) ?? today,
  ];
  const shown = clamp(date, bounds);

  const start = startOfMapDate(shown);
  const end = startOfMapDate(shiftDate(shown, 1));
  const startMinute = start.getTime() / MINUTE_MS;
  const dayMinutes = end.getTime() / MINUTE_MS - startMinute;
  const dayPosts = posts
    .filter((_, i) => queuedDates[i] === shown)
    .map((post) => ({ post, minute: quarterOf(post.scheduledTime) - startMinute }));

  // Posts queued under another interval can sit between this one's slots: finer cells show them too.
  const step =
    VALID_INTERVALS.toSorted((a, b) => b - a).find(
      (minutes) => minutes <= interval && dayPosts.every(({ minute }) => minute % minutes === 0)
    ) ?? FINEST_STEP;

  const cells = Array.from({ length: dayMinutes / step }, (_, i) => {
    const minute = i * step;
    const inCell = dayPosts.filter((entry) => entry.minute === minute).map((entry) => entry.post);
    if (inCell.length > 0) {
      return { kind: cellOf(inCell.length, inCell.some((post) => !post.sameSlot)), tag: postTag(inCell[0]) };
    }
    // Slots fall one second past the minute.
    const slot = new Date(addMinutes(start, minute).getTime() + 1000);
    const kind =
      minute % interval !== 0 ? CELL.offGrid
        : slot <= now ? CELL.past
          : sleepWindow && skipSleepWindow(slot, sleepWindow) !== slot ? CELL.sleep
            : CELL.empty;
    return { kind, tag: '' };
  });

  // From the clock itself: date-fns-tz's getTimezoneOffset is hours off around a change.
  const clockAt = (hour: number): number => Number(formatInTimeZone(addMinutes(start, hour * 60), config.timezone, 'H'));
  const changeHour = Array.from({ length: dayMinutes / 60 }, (_, hour) => hour).find((hour) => clockAt(hour) !== hour);

  const neighbour = (by: number): string => channels[(index + by + channels.length) % channels.length].channelId;
  return {
    c: channel.channelId,
    t: [...channelLabel(channel).replace(/\p{Cc}/gu, ' ')].slice(0, MAX_TITLE_LENGTH).join(''),
    p: neighbour(-1),
    n: neighbour(1),
    i: `${index + 1}/${channels.length}`,
    d: shown,
    a: today,
    b: bounds,
    s: step,
    m: startMinute,
    ...(changeHour !== undefined && {
      x: [changeHour * 60, (clockAt(changeHour) - changeHour) * 60] as [number, number],
    }),
    k: cells.map((cell) => cell.kind).join(''),
    g: cells.map((cell) => cell.tag).join(''),
    q: posts.length,
  };
}
