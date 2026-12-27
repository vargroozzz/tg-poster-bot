import { PostingChannel } from '../database/models/posting-channel.model.js';

export const VALID_INTERVALS = [15, 30, 60] as const;
export type PostInterval = (typeof VALID_INTERVALS)[number];

/** A channel's stored interval; 30 when it has none or an unknown one. */
export const toPostInterval = (stored: number | null | undefined): PostInterval =>
  VALID_INTERVALS.find((interval) => interval === stored) ?? 30;

export async function getPostInterval(channelId?: string): Promise<PostInterval> {
  if (channelId == null) return toPostInterval(null);
  const channel = await PostingChannel.findOne({ channelId }).select('postInterval');
  return toPostInterval(channel?.postInterval);
}

/** Write interval for a specific channel. */
export async function setChannelInterval(channelId: string, minutes: PostInterval): Promise<void> {
  await PostingChannel.findOneAndUpdate(
    { channelId },
    { $set: { postInterval: minutes } },
    { new: true }
  );
}

