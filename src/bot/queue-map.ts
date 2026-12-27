import type { Context } from 'grammy';
import { formatInTimeZone } from 'date-fns-tz';
import { config } from '../config/index.js';
import { getActivePostingChannels } from '../database/models/posting-channel.model.js';
import { isQueued } from '../database/models/scheduled-post.model.js';
import { ScheduledPostRepository, type PostOutline } from '../database/repositories/scheduled-post.repository.js';
import { QueuePreviewSenderService } from '../core/queue/queue-preview-sender.service.js';
import { buildQueueMap, isMapDate, mapDate, postTag, quarterOf, type QueueMapView } from '../core/queue/queue-map.js';
import { logger } from '../utils/logger.js';
import { getSleepWindow } from '../utils/sleep-window.js';
import { saveQueuePreview } from './handlers/callbacks/queue-preview-state.js';
import { createQueueChannelSelectKeyboard } from './keyboards/queue-channel-select.keyboard.js';
import { createQueueMapKeyboard } from './keyboards/queue-map.keyboard.js';
import { QUEUE_MAP_HTML } from './queue-map.page.js';
import { answerWidget, DB_TIMEOUT_MS, describeError, inTime } from './widget-query.js';

// Every request of the map starts with this; the sleep dial's never do.
const MAP_REQUEST = 'map:';
const NO_CHANNELS = '⚠️ No posting channels configured. Use /addchannel first.';
const NOT_QUEUED = 'That post is no longer in the queue: it was published, failed or deleted.';
const CAPTION =
  '📋 Queue map, Kyiv time\nFilled: a post, tap it for a preview. Outlined: only a reply sent with its parent. Dashed: sleep hours.';
// One tap sends at most this many previews; the list in /queue has the rest.
const MAX_PREVIEWS = 5;

export type QueueMapRequest =
  | { kind: 'day'; channelId: string; date: string }
  | { kind: 'open'; channelId: string; minute: number; tag: string };

export const isQueueMapQuery = (ctx: Context): boolean => ctx.widgetQuery?.data?.startsWith(MAP_REQUEST) ?? false;

/** "map:day:<channel>:<yyyymmdd>" or "map:open:<channel>:<minutes since the epoch>:<tag>"; undefined when it is neither. */
export function parseQueueMapRequest(data: string): QueueMapRequest | undefined {
  const day = /^map:day:(-?\d{1,20}|@\w{1,32}):(\d{8})$/.exec(data);
  if (day) return isMapDate(day[2]) ? { kind: 'day', channelId: day[1], date: day[2] } : undefined;
  const open = /^map:open:(-?\d{1,20}|@\w{1,32}):(\d{1,8}):([\w-]{4})$/.exec(data);
  return open ? { kind: 'open', channelId: open[1], minute: Number(open[2]), tag: open[3] } : undefined;
}

/** Three reads: the channels, the sleep hours and the channel's queue. Null without channels. */
async function loadMap(
  { channelId, date }: { channelId?: string; date: string }
): Promise<{ view: QueueMapView; posts: PostOutline[] } | null> {
  const [channels, sleepWindow] = await Promise.all([getActivePostingChannels(), getSleepWindow()]);
  if (channels.length === 0) return null;
  // A channel removed since the map was drawn gives way to the first one.
  const channel = channels.find((ch) => ch.channelId === channelId) ?? channels[0];
  const posts = await new ScheduledPostRepository().findQueueOutline(channel.channelId);
  return {
    view: buildQueueMap({ channels, channelId: channel.channelId, date, posts, sleepWindow, now: new Date() }),
    posts,
  };
}

/** The button flow: pick a channel, then page through its queue. */
export async function replyWithQueueList(ctx: Context): Promise<void> {
  const channels = await getActivePostingChannels();
  if (channels.length === 0) {
    await ctx.reply(NO_CHANNELS);
    return;
  }
  await ctx.reply('📋 Select a channel to view its queue:', {
    reply_markup: createQueueChannelSelectKeyboard(channels),
  });
}

/** The map, or the button flow when it can't be built or Telegram refuses the widget. */
export async function replyWithQueueMap(ctx: Context): Promise<void> {
  try {
    const map = await loadMap({ date: mapDate(new Date()) });
    if (map) {
      await ctx.replyWithWidget(QUEUE_MAP_HTML, {
        chat_data: JSON.stringify(map.view),
        caption: CAPTION,
        allow_queries: true,
        reply_markup: createQueueMapKeyboard(),
      });
      return;
    }
  } catch (error) {
    logger.warn(`Queue map not sent, using the list: ${describeError(error)}`);
  }
  await replyWithQueueList(ctx);
}

/** The posts to preview for a tapped cell, or what became of the one it showed. */
function findTapped(posts: PostOutline[], minute: number, tag: string): { open: PostOutline[]; msg: string; bad?: true } {
  const tagged = posts.filter((post) => postTag(post) === tag);
  const inCell = (post: PostOutline): boolean => quarterOf(post.scheduledTime) === minute;
  const post = tagged.find(inCell) ?? tagged[0];
  if (!post) return { open: [], msg: NOT_QUEUED, bad: true };
  if (!inCell(post)) {
    const time = formatInTimeZone(post.scheduledTime, config.timezone, 'd MMM, HH:mm');
    return { open: [], msg: `That post moved to ${time}. Tap it there.`, bad: true };
  }
  if (!isQueued(post)) return { open: [], msg: 'That post is going out right now.', bad: true };
  const queued = posts.filter((other) => inCell(other) && isQueued(other));
  const open = queued.slice(0, MAX_PREVIEWS);
  const count = open.length < queued.length ? `the first ${open.length} of ${queued.length}` : `${open.length}`;
  return { open, msg: open.length === 1 ? 'Preview on its way, below' : `Previews on their way, below: ${count}` };
}

async function sendPreviews(ctx: Context, userId: number, posts: PostOutline[]): Promise<void> {
  const repository = new ScheduledPostRepository();
  const sender = new QueuePreviewSenderService(ctx.api);
  // In turn, so they arrive in the order they'll be published.
  for (const { _id } of posts) {
    const postId = _id.toString();
    try {
      const post = await repository.findById(postId);
      if (!post || !isQueued(post)) {
        await ctx.api.sendMessage(userId, `❌ ${NOT_QUEUED}`);
        continue;
      }
      const sent = await sender.sendPreview(userId, post);
      saveQueuePreview(userId, { ...sent, postId, channelId: post.targetChannelId, page: 1 });
    } catch (error) {
      logger.error(`Queue map preview of post ${postId} failed: ${describeError(error)}`);
      await ctx.api.sendMessage(userId, '❌ Error generating preview.').catch(() => {});
    }
  }
}

export async function handleQueueMapQuery(ctx: Context): Promise<void> {
  const request = parseQueueMapRequest(ctx.widgetQuery?.data ?? '');
  const userId = ctx.from?.id;
  if (!request || !userId) {
    await answerWidget(ctx, { error: 'The bot did not understand the map. Send /queue for a new one.' });
    return;
  }

  const date = request.kind === 'day' ? request.date : mapDate(new Date(request.minute * 60_000));
  try {
    const map = await inTime(loadMap({ channelId: request.channelId, date }), DB_TIMEOUT_MS);
    if (!map) {
      await answerWidget(ctx, { error: NO_CHANNELS });
      return;
    }
    if (request.kind === 'day') {
      await answerWidget(ctx, map.view);
      return;
    }
    const { open, ...message } = findTapped(map.posts, request.minute, request.tag);
    await answerWidget(ctx, { ...map.view, ...message });
    // Not awaited: slow sends would get the query redelivered, and the previews sent again.
    void sendPreviews(ctx, userId, open);
  } catch (error) {
    logger.error(`Queue map ${request.kind} failed: ${describeError(error)}`);
    await answerWidget(ctx, { error: 'The bot could not read the queue.' });
  }
}
