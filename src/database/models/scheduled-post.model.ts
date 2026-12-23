import mongoose, { Schema, Document } from 'mongoose';
import type { ForwardInfo, MessageContent, TransformAction, TextHandling } from '../../types/message.types.js';

export interface RetryMetadata {
  attemptCount: number;
  lastAttemptAt?: Date;
  nextRetryAt?: Date;
  lastError?: string;
}

export interface IScheduledPost extends Document {
  scheduledTime: Date;
  targetChannelId: string;
  telegramScheduledMessageId?: number;
  originalForward: ForwardInfo;
  content: MessageContent;
  action: TransformAction;
  rawContent?: MessageContent;
  textHandling?: TextHandling;
  selectedUserId?: number | null;
  customText?: string;
  // Place the caption above the media rather than below it.
  textAbove?: boolean;
  // Spoiler state per album position; see core/sending/spoilers.ts.
  spoilers?: boolean[];
  status: 'pending' | 'publishing' | 'posted' | 'failed' | 'waiting_parent';
  publishingAt?: Date;
  postedAt?: Date;
  error?: string;
  retryMetadata?: RetryMetadata;
  // A reply — this post is a reply to parentPostId, and waits for it to publish
  parentPostId?: string;
  // A same-slot reply: holds no slot of its own and goes out right after its parent. It
  // rides on slotPostId's slot (the nearest ancestor that holds one) and mirrors its time.
  sameSlot: boolean;
  slotPostId?: string;
  replyToMessageId?: number;
  replyToChannelId?: string;
  createdAt: Date;
}

const scheduledPostSchema = new Schema<IScheduledPost>({
  scheduledTime: {
    type: Date,
    required: true,
    index: true,
  },
  targetChannelId: {
    type: String,
    required: true,
  },
  telegramScheduledMessageId: {
    type: Number,
  },
  originalForward: {
    messageId: { type: Number, required: true },
    chatId: { type: Number, required: true },
    fromUserId: Number,
    fromUsername: String,
    fromChannelId: Number,
    fromChannelUsername: String,
    fromChannelTitle: String,
    messageLink: String,
    mediaGroupMessageIds: [Number],
    replyChainMessageIds: [Number],
    replyParameters: {
      chatId: Number,
      messageId: Number,
      quote: Schema.Types.Mixed,
      origin: { chatId: Number, messageId: Number },
    },
    replyQuote: Schema.Types.Mixed,
  },
  content: {
    type: {
      type: String,
      enum: [
        'text', 'photo', 'video', 'document', 'animation', 'voice', 'audio', 'video_note',
        'sticker', 'dice', 'contact', 'location', 'venue', 'media_group', 'poll', 'rich',
      ],
      required: true,
    },
    text: String,
    attribution: String,
    // A rich post's blocks: a deep, Telegram-defined tree, so stored as-is.
    blocks: { type: Schema.Types.Mixed, default: undefined },
    fileId: String,
    hasSpoiler: Boolean,
    emoji: String,
    phoneNumber: String,
    firstName: String,
    lastName: String,
    vcard: String,
    latitude: Number,
    longitude: Number,
    title: String,
    address: String,
    mediaGroup: [
      {
        type: {
          type: String,
          enum: ['photo', 'video', 'document', 'audio'],
          required: true,
        },
        fileId: {
          type: String,
          required: true,
        },
        hasSpoiler: Boolean,
      },
    ],
    linkPreviewOptions: {
      is_disabled: Boolean,
    },
  },
  action: {
    type: String,
    enum: ['transform', 'forward'],
    required: true,
  },
  rawContent: {
    type: Schema.Types.Mixed,
  },
  textHandling: {
    type: String,
    enum: ['keep', 'remove', 'quote'],
  },
  selectedUserId: {
    type: Number,
    default: null,
  },
  customText: String,
  textAbove: Boolean,
  spoilers: { type: [Boolean], default: undefined },
  status: {
    type: String,
    enum: ['pending', 'publishing', 'posted', 'failed', 'waiting_parent'],
    default: 'pending',
    index: true,
  },
  publishingAt: {
    type: Date,
  },
  postedAt: {
    type: Date,
  },
  error: {
    type: String,
  },
  retryMetadata: {
    attemptCount: {
      type: Number,
      default: 0,
    },
    lastAttemptAt: Date,
    nextRetryAt: Date,
    lastError: String,
  },
  sameSlot: {
    type: Boolean,
    default: false,
  },
  slotPostId: {
    type: String,
    index: true,
    sparse: true,
  },
  parentPostId: {
    type: String,
    index: true,
    sparse: true,
  },
  replyToMessageId: {
    type: Number,
  },
  replyToChannelId: {
    type: String,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

// Statuses that are still queued and editable/deletable/movable: 'pending' and replies
// waiting on their parent. A post being published ('publishing') is excluded so it can't
// be edited, deleted, moved or attached to as a same-slot parent while in flight.
export const PENDING = 'pending' as const;
export const PUBLISHING = 'publishing' as const;
export const WAITING_PARENT = 'waiting_parent' as const;
export const POSTED = 'posted' as const;
export const FAILED = 'failed' as const;
export const QUEUED_STATUSES = [PENDING, WAITING_PARENT] as const;

// Statuses that still occupy a slot in the channel's queue. Includes 'publishing' so slot
// allocation never hands out a slot held by a post currently being sent (which keeps
// sameSlot: false in the unique slot index).
export const SLOT_HOLDING_STATUSES = [PENDING, WAITING_PARENT, PUBLISHING] as const;

/** Whether the post is still in the queue: not yet published, failed or gone. */
export const isQueued = (post: Pick<IScheduledPost, 'status'>): boolean =>
  QUEUED_STATUSES.some((s) => s === post.status);

// Compound unique index to prevent double-booking a slot. Same-slot replies hold none, so
// they're left out (a partial filter can only match on equality, hence sameSlot: false
// stored on every slot holder — migration 003 backfilled the older ones).
export const SLOT_INDEX_NAME = 'slot_unique';
scheduledPostSchema.index(
  { scheduledTime: 1, targetChannelId: 1 },
  { unique: true, partialFilterExpression: { sameSlot: false }, name: SLOT_INDEX_NAME }
);

/** Filter for the posts that hold a slot in their channel's queue. */
export const HOLDS_SLOT = { sameSlot: { $ne: true } } as const;

/** The slot a post goes out in: the post holding it, and its time. */
export interface PostSlot {
  slotPostId: string;
  scheduledTime: Date;
}

export const slotOf = (post: Pick<IScheduledPost, '_id' | 'scheduledTime' | 'sameSlot' | 'slotPostId'>): PostSlot => ({
  slotPostId: post.sameSlot && post.slotPostId ? post.slotPostId : post._id.toString(),
  scheduledTime: post.scheduledTime,
});

// Sparse index for usage-count aggregation in nickname keyboard
scheduledPostSchema.index({ selectedUserId: 1 }, { sparse: true });

export const ScheduledPost = mongoose.model<IScheduledPost>(
  'ScheduledPost',
  scheduledPostSchema
);
