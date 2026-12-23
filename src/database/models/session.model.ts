import mongoose, { Schema, Document } from 'mongoose';
import type { Message } from 'grammy/types';
import type { ForwardInfo, MessageContent, PostSelections } from '../../types/message.types.js';
import type { ExpectedExternalOrigin, ForwardBeforeReply } from '../../core/posting/external-reply.js';
import { SessionState } from '../../shared/constants/flow-states.js';

/**
 * Session model for database-backed flow state management
 * Will replace in-memory pendingForwards Map in Phase 4
 */
export interface ISession extends Document, PostSelections {
  userId: number;
  messageId: number;
  chatId: number;
  state: SessionState;
  originalMessage?: Message;
  previewMessageId?: number;
  previewMessageIds?: number[];
  // The preview message carrying the caption — the one a text-placement toggle edits.
  previewContentMessageId?: number;
  editingPostId?: string;
  editingOriginalChannelId?: string;
  editingOriginalScheduledTime?: Date;
  editingRawContent?: MessageContent;
  editingOriginalForward?: ForwardInfo;
  isReply?: boolean;
  proposalPending?: boolean;
  // The user who proposed this post. Set at handoff and preserved even after the owner
  // takes the session over via "Back to adjust" (which re-homes userId to the owner), so
  // attribution, promotion, and decline-notify still target the original proposer.
  proposedByUserId?: number;
  replyParentPostId?: string;
  replyMode?: 'together' | 'separated';
  // A reply to a post already published in a channel (from a pasted post link), instead of
  // a queued parent.
  replyToChannelId?: string;
  replyToMessageId?: number;
  // The bot's echo of the parent's text on 💬 Add reply — only a quote of this message is kept.
  replyQuoteSourceId?: number;
  // The Telegram update (a pasted post link, or a 💬 Add reply tap) that started this reply
  // session, so a twice-delivered update doesn't start it again.
  replyTriggerUpdateId?: number;
  // External reply to a channel the bot isn't in: the original post to forward first (in the
  // owner's PM), the origin we're waiting for the owner to forward, the prompt to clean up, or
  // the owner's choice to publish without the original.
  forwardBeforeReply?: ForwardBeforeReply;
  externalReplyExpected?: ExpectedExternalOrigin;
  externalReplyPromptMessageId?: number;
  dropExternalReply?: boolean;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

const sessionSchema = new Schema<ISession>({
  userId: {
    type: Number,
    required: true,
    index: true,
  },
  messageId: {
    type: Number,
    required: true,
  },
  chatId: {
    type: Number,
    required: true,
  },
  state: {
    type: String,
    required: true,
  },
  originalMessage: {
    type: Schema.Types.Mixed,
    required: false,
  },
  selectedChannel: String,
  selectedAction: {
    type: String,
    enum: ['transform', 'forward'],
  },
  textHandling: {
    type: String,
    enum: ['keep', 'remove', 'quote'],
  },
  selectedUserId: Number,
  customText: String,
  textAbove: Boolean,
  spoilers: { type: [Boolean], default: undefined },
  spoilerMenu: Boolean,
  waitingForCustomText: Boolean,
  mediaGroupMessages: [Schema.Types.Mixed],
  replyChainMessages: [Schema.Types.Mixed],
  previewMessageId: {
    type: Number,
    required: false,
  },
  previewMessageIds: {
    type: [Number],
    default: undefined,
  },
  previewContentMessageId: {
    type: Number,
    required: false,
  },
  editingPostId: { type: String },
  editingOriginalChannelId: { type: String },
  editingOriginalScheduledTime: { type: Date },
  editingRawContent: { type: Schema.Types.Mixed },
  editingOriginalForward: { type: Schema.Types.Mixed },
  isReply: { type: Boolean },
  proposalPending: { type: Boolean },
  proposedByUserId: { type: Number },
  replyParentPostId: { type: String },
  replyMode: { type: String, enum: ['together', 'separated'] },
  replyQuoteSourceId: { type: Number },
  replyToChannelId: { type: String },
  replyToMessageId: { type: Number },
  replyTriggerUpdateId: { type: Number },
  forwardBeforeReply: { type: Schema.Types.Mixed },
  externalReplyExpected: { type: Schema.Types.Mixed },
  externalReplyPromptMessageId: { type: Number },
  dropExternalReply: { type: Boolean },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  updatedAt: {
    type: Date,
    default: Date.now,
  },
  expiresAt: {
    type: Date,
    required: true,
    index: true,
  },
});

// Compound index for finding sessions by user and message
sessionSchema.index({ userId: 1, messageId: 1 }, { unique: true });

// TTL index for automatic cleanup
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Session = mongoose.model<ISession>('Session', sessionSchema);
