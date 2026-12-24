// src/bot/handlers/callbacks/scheduling.ts
import { Context } from 'grammy';
import type { InlineKeyboardMarkup, Message } from 'grammy/types';
import { quoteBlocker } from '../../../core/posting/reply-quote.js';
import { bot } from '../../bot.js';
import { parseForwardInfo } from '../../../utils/message-parser.js';
import { transformerService } from '../../../services/transformer.service.js';
import { extractMessageContent, promptReplyAction } from '../forward.handler.js';
import { createChannelSelectKeyboard } from '../../keyboards/channel-select.keyboard.js';
import { flowCallbacks } from '../../keyboards/flow-callbacks.js';
import { createReplySlotKeyboard, offersSameSlot } from '../../keyboards/reply-slot.keyboard.js';
import {
  createAddReplyKeyboard,
  createProposalPreviewKeyboard,
} from '../../keyboards/preview-action.keyboard.js';
import { isQueued, slotOf } from '../../../database/models/scheduled-post.model.js';
import type { MessageContent } from '../../../types/message.types.js';
import { nextSpoilers, spoilerSlots, withSpoilers } from '../../../core/sending/spoilers.js';
import { sendsAsRich } from '../../../core/sending/media-sender.service.js';
import { CustomTextPreset } from '../../../database/models/custom-text-preset.model.js';
import { formatSlotTime } from '../../../utils/time-slots.js';
import { logger } from '../../../utils/logger.js';
import { ErrorMessages } from '../../../shared/constants/error-messages.js';
import { NICKNAME_NONE_KEY } from '../../keyboards/nickname-select.keyboard.js';
import { findNicknameByUserId } from '../../../shared/helpers/nickname.helper.js';
import { channelLabel } from '../../../shared/helpers/channel.helper.js';
import { PostSchedulerService } from '../../../core/posting/post-scheduler.service.js';
import { config } from '../../../config/index.js';
import {
  canAcceptProposal,
  isOwnSessionOrOwner,
  MAX_PENDING_PROPOSALS,
} from '../../../core/proposals/proposal.js';
import {
  getUserNickname,
  getUserNicknameStatus,
  confirmUserNickname,
} from '../../../database/models/user-nickname.model.js';
import { PreviewGeneratorService } from '../../../core/preview/preview-generator.service.js';
import { PreviewSenderService, previewKeyboardFor } from '../../../core/preview/preview-sender.service.js';
import { SessionState } from '../../../shared/constants/flow-states.js';
import type { FlowEvent } from '../../../shared/constants/flow-states.js';
import { transition } from '../../../core/session/session-state-machine.js';
import {
  classifyScheduleConfirm,
  textAboveFor,
  spoilersFor,
  publishedReplyTarget,
} from '../../../core/session/preview-route.js';
import type { ScheduleRoute } from '../../../core/session/preview-route.js';
import { PostingChannel, getActivePostingChannels } from '../../../database/models/posting-channel.model.js';
import { ScheduledPostRepository } from '../../../database/repositories/scheduled-post.repository.js';
import { QueueService } from '../../../core/queue/queue.service.js';
import type { ISession } from '../../../database/models/session.model.js';
import { editSeed } from '../../../core/session/session.service.js';
import {
  getSessionService,
  deletePreviewMessages,
  showPreview,
  renderStep,
  creditUserId,
  knownCredit,
} from './shared.js';
import { editEntryBlocker, movedReplyFields } from './edit-entry.js';
import {
  buildReplyForwardInfo,
  stripExternalReply,
  toParentForwardInfo,
} from '../../../core/posting/external-reply.js';
import {
  EXT_REPLY_CALLBACK_PATTERN,
  EXT_REPLY_CANCEL,
} from '../../../shared/constants/external-reply-callbacks.js';

const postScheduler = new PostSchedulerService();
const queueService = new QueueService();

// The confirmation's reply buttons, offering a quoted reply only when the stored post has text to quote.
async function addReplyKeyboard(postId: string): Promise<InlineKeyboardMarkup> {
  const post = await new ScheduledPostRepository().findById(postId);
  return createAddReplyKeyboard(postId, !post || !quoteBlocker(post));
}

async function getPendingForward(userId: number, messageId: number): Promise<ISession | undefined> {
  const sessionSvc = getSessionService();
  if (!sessionSvc) return undefined;
  try {
    const session = await sessionSvc.findByMessage(userId, messageId);
    if (session) logger.debug(`Found session in DB for message ${messageId}`);
    return session ?? undefined;
  } catch (error) {
    logger.error('Error fetching session from DB:', error);
    return undefined;
  }
}

// Every event-dispatching callback shares the same shell: ack, find the original
// message and its session, build a FlowEvent, then run the transition + render.
// `match` is grammy's regex capture for this callback (undefined for plain-string
// filters). The builder returns null when it already handled the response
// (self-loops, validation errors).
type Dispatch = {
  ctx: Context;
  session: ISession;
  originalMessage: Message;
  match: RegExpMatchArray | undefined;
};

function transitionCallback(
  fallbackMessage: string,
  errorLog: string,
  buildEvent: (d: Dispatch) => Promise<FlowEvent | null> | FlowEvent | null
): (ctx: Context) => Promise<void> {
  return async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});

      const originalMessage = ctx.callbackQuery?.message?.reply_to_message;
      if (!originalMessage) {
        await ErrorMessages.originalMessageNotFound(ctx);
        return;
      }

      const session = await getPendingForward(ctx.from?.id ?? 0, originalMessage.message_id);
      if (!session) {
        // In a group, "expired" would replace someone else's live prompt.
        const fromId = ctx.from?.id;
        if (fromId !== config.authorizedUserId && originalMessage.from?.id !== fromId) return;
        await ErrorMessages.sessionExpired(ctx);
        return;
      }

      const match = Array.isArray(ctx.match) ? ctx.match : undefined;
      const event = await buildEvent({ ctx, session, originalMessage, match });
      if (!event) return;

      const key = session._id.toString();
      const { newState, step, sessionUpdates } = transition(session.state, event);
      await getSessionService().updateState(key, newState, sessionUpdates);
      await renderStep(ctx, step, key);
    } catch (error) {
      await ErrorMessages.catchAndReply(ctx, error, fallbackMessage, errorLog);
    }
  };
}

// Resolved context shared by every preview:* handler.
type Confirm = {
  ctx: Context;
  session: ISession;
  sessionKey: string;
  sessionSvc: ReturnType<typeof getSessionService>;
  fromId: number | undefined;
};

// The preview:* callbacks (schedule/cancel/back) key off a sessionId in the
// callback data rather than the original message, so they share a different
// shell: ack, pull sessionKey from the regex, load the session by id.
function previewCallback(
  fallbackMessage: string,
  errorLog: string,
  handler: (d: Confirm) => Promise<void>
): (ctx: Context) => Promise<void> {
  return async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});

      const sessionKey = Array.isArray(ctx.match) ? ctx.match[1] : undefined;
      if (!sessionKey) {
        await ctx.reply('Invalid session.');
        return;
      }

      const sessionSvc = getSessionService();
      const session = await sessionSvc.findById(sessionKey);
      if (!session) {
        await ctx.reply('Session expired. Please forward the message again.');
        return;
      }

      // The session id comes from callback data: a non-owner may act only on their own.
      if (!isOwnSessionOrOwner(session, ctx.from?.id, config.authorizedUserId)) {
        logger.warn(`Preview callback from user ${ctx.from?.id} on another user's session ${sessionKey} refused`);
        return;
      }

      // Edit and reply sessions change the queue without the owner's review: never a proposer's.
      if (ctx.from?.id !== config.authorizedUserId && classifyScheduleConfirm(session) !== 'normal') {
        logger.warn(`Preview callback from user ${ctx.from?.id} on owner-only session ${sessionKey} refused`);
        return;
      }

      await handler({ ctx, session, sessionKey, sessionSvc, fromId: ctx.from?.id });
    } catch (error) {
      await ErrorMessages.catchAndReply(ctx, error, fallbackMessage, errorLog);
    }
  };
}

/**
 * Whether a tap on a live preview's adjust buttons should be ignored: the preview was
 * already confirmed, or a handed-off proposal is now the owner's and a tap from the
 * proposer would re-home the preview message IDs into their chat.
 */
async function isStalePreviewTap({ ctx, session, fromId }: Confirm): Promise<boolean> {
  const stale =
    session.state !== SessionState.PREVIEW ||
    (!!session.proposalPending && fromId !== config.authorizedUserId);

  if (stale) await ctx.deleteMessage().catch(() => {});
  return stale;
}

/** What the preview currently shows, spoiler overrides included. */
async function currentPreviewContent(session: ISession): Promise<MessageContent> {
  return withSpoilers(await new PreviewGeneratorService().generatePreview(session), spoilersFor(session));
}

/**
 * Shared body of the spoiler toggles: decide the session change from the content the
 * preview is currently showing, then re-render. `update` is handed the already overridden
 * content, so slot states read as what the user sees.
 */
function spoilerCallback(
  errorLog: string,
  update: (c: Confirm, content: MessageContent) => Partial<ISession>
): (ctx: Context) => Promise<void> {
  return previewCallback('Error changing spoiler.', errorLog, async (c) => {
    const { ctx, session, sessionKey, sessionSvc, fromId } = c;

    if (await isStalePreviewTap(c)) return;

    await sessionSvc.update(sessionKey, update(c, await currentPreviewContent(session)));

    if (fromId) await deletePreviewMessages(ctx, fromId, session);
    await showPreview(ctx, sessionKey);

    logger.info(`Spoilers changed for session ${sessionKey}`);
  });
}

// Delete the preview message(s) and the control message. Shared by the confirm
// flow (finalizePreview) and the cancel/back flows, which close the session out
// at different points.
async function teardownPreviewMessages({ ctx, session, fromId }: Confirm): Promise<void> {
  if (fromId) await deletePreviewMessages(ctx, fromId, session);
  await ctx.deleteMessage().catch((err) => logger.warn('Failed to delete control message:', err));
}

// Tear down the preview + control messages and close out the session.
async function finalizePreview(c: Confirm): Promise<void> {
  await teardownPreviewMessages(c);
  await c.sessionSvc.complete(c.sessionKey);
}

// Everything a Back drops: the flow restarts at channel selection, so no earlier tap may
// survive it — including the preview-only toggles, which no later step asks about again.
// Listed explicitly (not omitted) because updateState turns undefined into a $unset.
const CLEARED_SELECTIONS: Partial<ISession> = {
  selectedChannel: undefined,
  selectedAction: undefined,
  selectedUserId: undefined,
  textHandling: undefined,
  customText: undefined,
  textAbove: undefined,
  spoilers: undefined,
  spoilerMenu: undefined,
  waitingForCustomText: undefined,
  previewMessageId: undefined,
  previewMessageIds: undefined,
  previewContentMessageId: undefined,
};

async function channelLabelById(channelId: string): Promise<string> {
  const doc = await PostingChannel.findOne({ channelId }).lean();
  return channelLabel(doc ?? { channelId });
}

// ── preview:schedule, one function per route (see classifyScheduleConfirm) ──

async function confirmEdit(c: Confirm, route: ScheduleRoute): Promise<void> {
  const { ctx, session, sessionKey } = c;
  const {
    editingPostId,
    editingOriginalChannelId,
    editingOriginalScheduledTime,
    editingRawContent,
    editingOriginalForward,
  } = session;

  // Inline guard also narrows the optional editing* fields for the rest of the body.
  if (!editingPostId || !editingRawContent || !editingOriginalForward || !editingOriginalScheduledTime || !editingOriginalChannelId) {
    await ctx.reply('❌ Edit session is corrupted. Please start over.');
    return;
  }

  const repository = new ScheduledPostRepository();
  // A failed post (/failed) goes back in the queue first, at its channel's next free slot.
  const scheduledTime = (await repository.requeueIfFailed(editingPostId)) ?? editingOriginalScheduledTime;

  if (route === 'edit-same-channel') {
    let newContent = editingRawContent;
    if (session.selectedAction === 'transform') {
      const selectedNickname = session.selectedUserId
        ? await findNicknameByUserId(session.selectedUserId)
        : null;
      newContent = await transformerService.transformContent(
        editingRawContent,
        editingOriginalForward,
        'transform',
        session.textHandling ?? 'keep',
        selectedNickname,
        session.customText
      );
    }

    const updated = await repository.updatePost(editingPostId, {
      content: newContent,
      action: session.selectedAction ?? 'transform',
      rawContent: editingRawContent,
      textHandling: session.textHandling,
      selectedUserId: session.selectedUserId,
      customText: session.customText,
      // Explicit false, not undefined: Mongoose drops undefined from $set, which would
      // leave a stale "above" on a post whose text no longer supports it.
      textAbove: textAboveFor(session) ?? false,
      spoilers: spoilersFor(session),
    });

    await finalizePreview(c);

    if (!updated) {
      await ctx.reply('⚠️ Post was already published — your changes were not applied.');
      return;
    }

    await ctx.reply(
      `✅ Post updated!\nTarget: ${await channelLabelById(editingOriginalChannelId)}\nScheduled for: ${formatSlotTime(scheduledTime)}`,
      { reply_markup: await addReplyKeyboard(editingPostId) }
    );
  } else {
    // Replies to this post point at the post being replaced, so carry them to its successor below.
    const moving = await repository.findById(editingPostId);
    // If this post is itself a reply, it keeps what it answers, and a same-slot one its slot.
    const { replyTo, parentPostId, sameSlot } = movedReplyFields(moving);

    // Moving channels is delete + reschedule, so bail if the delete found nothing pending —
    // scheduling anyway would duplicate a post the worker had already published.
    if (!(await queueService.deleteAndCascade(editingPostId, { keepReplies: true }))) {
      await finalizePreview(c);
      await ctx.reply('⚠️ Post was already published — it was not moved.');
      return;
    }

    const newChannelId = session.selectedChannel ?? editingOriginalChannelId;
    const { scheduledTime: movedTime, postId: movedPostId } =
      session.selectedAction === 'forward'
        ? await postScheduler.scheduleForwardPost({
            targetChannelId: newChannelId,
            forwardInfo: editingOriginalForward,
            content: editingRawContent,
            replyTo,
            parentPostId,
            sameSlot,
          })
        : await postScheduler.scheduleTransformPost({
            targetChannelId: newChannelId,
            forwardInfo: editingOriginalForward,
            content: editingRawContent,
            replyTo,
            parentPostId,
            sameSlot,
            textHandling: session.textHandling ?? 'keep',
            selectedUserId: session.selectedUserId,
            customText: session.customText,
            textAbove: textAboveFor(session),
            spoilers: spoilersFor(session),
          });

    if (parentPostId) {
      await repository.settleRepliesOf(parentPostId);
    }
    await repository.reparentSeparatedReplies(editingPostId, movedPostId, editingOriginalChannelId, newChannelId, {
      slotPostId: sameSlot?.slotPostId ?? movedPostId,
      scheduledTime: movedTime,
    });

    await finalizePreview(c);

    await ctx.reply(
      `✅ Moved to ${await channelLabelById(newChannelId)}\nScheduled for: ${formatSlotTime(movedTime)}`,
      { reply_markup: await addReplyKeyboard(movedPostId) }
    );
  }

  logger.info(`Edit confirmed for session ${sessionKey}`);
}

async function confirmReply(c: Confirm, route: ScheduleRoute): Promise<void> {
  const { ctx, session } = c;

  const replyOriginalMessage = session.originalMessage;
  if (!replyOriginalMessage) {
    await ctx.reply('Reply session is corrupted. Please start over.');
    return;
  }

  const replySelectedChannel = session.selectedChannel;
  if (!replySelectedChannel) {
    await ctx.reply('No channel selected for reply.');
    return;
  }

  // Routing guarantees one of these; the guard just narrows them for TypeScript.
  const parentPostId = session.replyParentPostId;
  const publishedParent = publishedReplyTarget(session);
  if (!parentPostId && !publishedParent) {
    await ctx.reply('Reply session is corrupted. Please start over.');
    return;
  }

  const repository = new ScheduledPostRepository();
  const parentPost = parentPostId ? await repository.findById(parentPostId) : null;

  const replyForwardInfo = parseForwardInfo(replyOriginalMessage);
  const replyMediaGroupMessages = session.mediaGroupMessages;
  if (replyMediaGroupMessages && replyMediaGroupMessages.length > 1) {
    replyForwardInfo.mediaGroupMessageIds = replyMediaGroupMessages.map((m) => m.message_id);
  }

  const replyContent = extractMessageContent(replyOriginalMessage, replyMediaGroupMessages);
  if (!replyContent) {
    await ctx.reply('Unsupported reply content type.');
    return;
  }

  const {
    textHandling: replyTextHandling = 'keep',
    selectedUserId: replyUserId,
    customText: replyCustomText,
    selectedAction: replyAction = 'transform',
  } = session;

  // Together rides on the parent's slot and holds none; separated takes a slot of its own,
  // never before the parent goes out.
  const together = route === 'reply-together';
  if (together && !(parentPost && isQueued(parentPost))) {
    await finalizePreview(c);
    await ctx.reply('⚠️ Parent post was already published — reply could not be scheduled with it.');
    return;
  }

  const baseReplyParams = {
    targetChannelId: replySelectedChannel,
    originalMessage: replyOriginalMessage,
    forwardInfo: replyForwardInfo,
    content: replyContent,
    replyTo: publishedParent,
    parentPostId,
    ...(together && parentPost ? { sameSlot: slotOf(parentPost) } : { notBefore: parentPost?.scheduledTime }),
  };

  const { scheduledTime: scheduledReplyTime, postId: replyPostId } =
    replyAction === 'forward'
      ? await postScheduler.scheduleForwardPost(baseReplyParams)
      : await postScheduler.scheduleTransformPost({
          ...baseReplyParams,
          textHandling: replyTextHandling,
          selectedUserId: replyUserId,
          customText: replyCustomText,
          textAbove: textAboveFor(session),
          spoilers: spoilersFor(session),
        });

  // The parent may have gone out, failed or been deleted while this reply was being made.
  const settled = parentPostId ? await repository.settleRepliesOf(parentPostId) : 'released';
  // A same-slot reply whose parent was deleted has no slot to ride on: it takes its own.
  const replySlotTime =
    together && settled === 'standalone'
      ? await repository.takeOwnSlot(replyPostId, replySelectedChannel, {})
      : scheduledReplyTime;

  await finalizePreview(c);

  if (settled === 'failed') {
    await ctx.reply('❌ The post this replies to failed to publish, so the reply was not scheduled.');
    return;
  }
  await ctx.reply(
    settled === 'standalone'
      ? `⚠️ The post this replies to was deleted, so the reply will post on its own at ${formatSlotTime(replySlotTime)}. Delete it from /queue if unwanted.`
      : together
        ? `↩️ Reply scheduled with the parent post at ${formatSlotTime(replySlotTime)}`
        : `↩️ Reply scheduled for ${formatSlotTime(replySlotTime)}`,
    { reply_markup: await addReplyKeyboard(replyPostId) }
  );
  logger.info(`${together ? 'Same-slot' : 'Separated'} reply scheduled at ${formatSlotTime(replySlotTime)}, post ${replyPostId}`);
}

// A non-owner confirming their preview does not schedule — it hands the assembled post to
// the owner, who gets the same preview with a Schedule/Cancel keyboard.
async function handoffToOwner(c: Confirm): Promise<void> {
  const { ctx, session, sessionKey, sessionSvc, fromId } = c;

  // A double-tap can race the teardown below; if this session was already handed off,
  // do nothing rather than sending the owner a second preview and orphaning the first.
  if (session.proposalPending) {
    await ctx.deleteMessage().catch(() => {});
    return;
  }

  const proposerId = session.userId;

  const status = (await getUserNicknameStatus(proposerId)) ?? 'unconfirmed';
  const pending = await sessionSvc.countPendingProposals(proposerId);
  if (!canAcceptProposal(status, pending, MAX_PENDING_PROPOSALS)) {
    if (fromId) await deletePreviewMessages(ctx, fromId, session);
    await ctx.deleteMessage().catch(() => {});
    await sessionSvc.complete(sessionKey);
    await ctx.reply(
      `⏳ You already have ${MAX_PENDING_PROPOSALS} proposals awaiting review. ` +
        `Please wait until they're handled.`
    );
    return;
  }

  // Tear down the proposer's own preview + control message.
  if (fromId) await deletePreviewMessages(ctx, fromId, session);
  await ctx.deleteMessage().catch(() => {});

  // Mark as a pending proposal (stays in PREVIEW so it counts toward the cap) and record
  // the proposer so attribution/promotion survive an owner "Back to adjust" takeover.
  await sessionSvc.update(sessionKey, { proposalPending: true, proposedByUserId: proposerId });
  const updated = await sessionSvc.findById(sessionKey);
  if (!updated) return;

  const nickname = (await getUserNickname(proposerId)) ?? 'someone';
  const prefix = `📨 <b>Proposed by ${nickname}</b>${status === 'unconfirmed' ? ' (unconfirmed)' : ''}`;

  // Back-to-adjust re-forwards the single original message into the owner's chat; albums
  // and threads can't be re-anchored without losing their grouping, so they omit Back.
  const isSingleMessage =
    (updated.mediaGroupMessages?.length ?? 0) <= 1 && (updated.replyChainMessages?.length ?? 0) <= 1;

  const previewContent = await new PreviewGeneratorService().generatePreview(updated);
  await new PreviewSenderService(ctx.api).sendPreview(
    config.authorizedUserId,
    previewContent,
    sessionKey,
    { keyboard: createProposalPreviewKeyboard(sessionKey, isSingleMessage), controlPrefix: prefix }
  );

  await ctx.reply('✅ Sent for review. You will be notified once it is scheduled.');
  logger.info(`Proposal ${sessionKey} from user ${proposerId} handed off to owner`);
}

async function confirmForwardAndReply(c: Confirm): Promise<void> {
  const { ctx, session, sessionKey, fromId } = c;

  if (fromId !== undefined && fromId !== config.authorizedUserId) {
    await ctx.deleteMessage().catch(() => {});
    return;
  }

  const originalMessage = session.originalMessage;
  const selectedChannel = session.selectedChannel;
  const orig = session.forwardBeforeReply;
  if (!originalMessage || !selectedChannel || !orig) {
    await ctx.reply('Session is corrupted. Please send the message again.');
    return;
  }

  const mediaGroupMessages = session.mediaGroupMessages;
  const parsedForward = parseForwardInfo(originalMessage);
  const rawForwardInfo =
    mediaGroupMessages && mediaGroupMessages.length > 1
      ? { ...parsedForward, mediaGroupMessageIds: mediaGroupMessages.map((msg) => msg.message_id) }
      : parsedForward;
  const replyForwardInfo = buildReplyForwardInfo(rawForwardInfo);

  const replyContent = extractMessageContent(originalMessage, mediaGroupMessages);
  if (!replyContent) {
    await ctx.reply('Unsupported message type.');
    return;
  }

  const { scheduledTime, replyPostId } = await postScheduler.scheduleForwardAndReply({
    targetChannelId: selectedChannel,
    parentForwardInfo: toParentForwardInfo(orig),
    parentContent: orig.content,
    replyAction: session.selectedAction === 'forward' ? 'forward' : 'transform',
    replyOriginalMessage: originalMessage,
    replyForwardInfo,
    replyContent,
    textHandling: session.textHandling ?? 'keep',
    selectedUserId: session.selectedUserId,
    customText: session.customText,
    textAbove: textAboveFor(session),
    spoilers: spoilersFor(session),
  });

  await finalizePreview(c);

  await ctx.reply(
    `↩️ Original + reply scheduled!\nTarget: ${await channelLabelById(selectedChannel)}\nScheduled for: ${formatSlotTime(scheduledTime)}`,
    { reply_markup: await addReplyKeyboard(replyPostId) }
  );

  logger.info(`Forward + reply scheduled for session ${sessionKey}, reply post ${replyPostId}`);
}

async function confirmNew(c: Confirm): Promise<void> {
  const { ctx, session, sessionKey, fromId } = c;

  // Non-owner confirming = propose, not schedule.
  if (fromId !== undefined && fromId !== config.authorizedUserId) {
    await handoffToOwner(c);
    return;
  }

  const originalMessage = session.originalMessage;
  if (!originalMessage) {
    await ctx.reply('Session is corrupted. Please forward the message again.');
    return;
  }

  const selectedChannel = session.selectedChannel;
  if (!selectedChannel) {
    await ctx.reply('No channel selected.');
    return;
  }

  const mediaGroupMessages = session.mediaGroupMessages;
  const parsedForwardInfo = parseForwardInfo(originalMessage);
  const forwardInfo = session.dropExternalReply
    ? stripExternalReply(parsedForwardInfo)
    : parsedForwardInfo;
  if (mediaGroupMessages && mediaGroupMessages.length > 1) {
    forwardInfo.mediaGroupMessageIds = mediaGroupMessages.map((msg) => msg.message_id);
  }
  // For reply chains, store all message IDs so the post worker forwards the full thread
  const replyChainMessages = session.replyChainMessages;
  if (replyChainMessages && replyChainMessages.length > 1) {
    forwardInfo.replyChainMessageIds = replyChainMessages.map((msg) => msg.message_id);
  }

  const content = extractMessageContent(originalMessage, mediaGroupMessages);
  if (!content) {
    await ctx.reply('Unsupported message type.');
    return;
  }

  const { textHandling = 'keep', selectedUserId, customText } = session;
  const baseParams = { targetChannelId: selectedChannel, originalMessage, forwardInfo, content };

  const { scheduledTime, postId } =
    session.selectedAction === 'forward'
      ? await postScheduler.scheduleForwardPost(baseParams)
      : await postScheduler.scheduleTransformPost({
          ...baseParams,
          textHandling,
          selectedUserId,
          customText,
          textAbove: textAboveFor(session),
          spoilers: spoilersFor(session),
        });

  await finalizePreview(c);

  // Owner just scheduled a proposal → promote the proposer and notify them.
  const scheduledProposer = session.proposedByUserId;
  if (scheduledProposer != null && scheduledProposer !== config.authorizedUserId) {
    await confirmUserNickname(scheduledProposer);
    await ctx.api
      .sendMessage(scheduledProposer, '✅ Your proposed post was scheduled.')
      .catch(() => {});
    logger.info(`Proposer ${scheduledProposer} promoted to confirmed via scheduled proposal`);
  }

  await ctx.reply(
    `Post scheduled!\nTarget: ${await channelLabelById(selectedChannel)}\nScheduled for: ${formatSlotTime(scheduledTime)}`,
    { reply_markup: await addReplyKeyboard(postId) }
  );

  logger.info(`Post scheduled from preview for session ${sessionKey}`);
}

// Route → confirm handler. Typed as Record<ScheduleRoute, …> so adding a route
// to the union without a handler here is a compile error.
const SCHEDULE_CONFIRM: Record<ScheduleRoute, (c: Confirm, route: ScheduleRoute) => Promise<void>> = {
  'edit-same-channel': confirmEdit,
  'edit-move-channel': confirmEdit,
  'reply-together': confirmReply,
  'reply-separated': confirmReply,
  'reply-published': confirmReply,
  'forward-and-reply': (c) => confirmForwardAndReply(c),
  normal: (c) => confirmNew(c),
};

// A reply's slot is settled: on to its action choice.
async function toReplyAction(
  ctx: Context,
  session: ISession,
  fields: Pick<ISession, 'replyMode'> & Partial<Pick<ISession, 'selectedChannel'>>
): Promise<void> {
  const sessionId = session._id.toString();
  await getSessionService().updateState(sessionId, SessionState.ACTION_SELECT, fields);
  await promptReplyAction(ctx, sessionId, session.originalMessage, true, (text, other) =>
    ctx.editMessageText(text, other)
  );
}

export function registerScheduling(): void {

  // External reply whose original couldn't be reached: owner chooses to publish without it or cancel.
  bot.callbackQuery(EXT_REPLY_CALLBACK_PATTERN, async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});
      const match = Array.isArray(ctx.match) ? ctx.match : undefined;
      const decision = match?.[1];
      const sessionId = match?.[2];
      if (!decision || !sessionId) return;

      const sessionSvc = getSessionService();
      const session = await sessionSvc.findById(sessionId);
      if (!session || session.userId !== ctx.from?.id || session.state !== SessionState.WAITING_FOR_ORIGINAL_FORWARD) {
        await ctx.deleteMessage().catch(() => {});
        return;
      }

      if (decision === EXT_REPLY_CANCEL) {
        await sessionSvc.complete(sessionId);
        await ctx.editMessageText('Cancelled.').catch(() => {});
        return;
      }

      const postingChannels = await getActivePostingChannels();
      if (postingChannels.length === 0) {
        await sessionSvc.complete(sessionId);
        await ctx.editMessageText('⚠️ No posting channels configured. Add channels first with /addchannel.');
        return;
      }

      await sessionSvc.updateState(sessionId, SessionState.CHANNEL_SELECT, {
        dropExternalReply: true,
        externalReplyExpected: undefined,
        externalReplyPromptMessageId: undefined,
      });
      await ctx.editMessageText('📍 Select target channel (publishing without the original post):', {
        reply_markup: createChannelSelectKeyboard(postingChannels),
      });
    } catch (error) {
      await ErrorMessages.catchAndReply(
        ctx,
        error,
        'Error processing your choice. Please try again.',
        'Error in extreply callback'
      );
    }
  });

  // Handle channel selection
  bot.callbackQuery(/^select_channel:(.+)$/, transitionCallback(
    'Error processing channel selection. Please try again.',
    'Error in channel selection callback',
    async ({ ctx, session, originalMessage, match }) => {
      const selectedChannelId = match?.[1];
      if (!selectedChannelId) {
        await ctx.editMessageText('❌ Invalid channel selection.');
        return null;
      }

      // Reply sessions: advance to REPLY_SLOT_CHOICE and show slot keyboard, unless the parent
      // already went out: it has no slot left to share, so the reply takes its own.
      if (session.isReply) {
        const parent = session.replyParentPostId
          ? await new ScheduledPostRepository().findById(session.replyParentPostId)
          : null;
        if (!offersSameSlot(parent)) {
          await toReplyAction(ctx, session, { replyMode: 'separated', selectedChannel: selectedChannelId });
          return null;
        }
        await getSessionService().updateState(session._id.toString(), SessionState.REPLY_SLOT_CHOICE, {
          selectedChannel: selectedChannelId,
        });
        await ctx.editMessageText('When should this reply be sent?', {
          reply_markup: createReplySlotKeyboard(session._id.toString()),
        });
        return null;
      }

      if (session.forwardBeforeReply) {
        const poll = originalMessage.poll;
        if (poll?.type === 'quiz' && poll.correct_option_ids === undefined) {
          await getSessionService().complete(session._id.toString());
          await ctx.editMessageText(
            "❌ This quiz can't be posted as a reply: Telegram only lets a bot copy a quiz whose answer it knows. " +
              'Send it as a post of its own instead.'
          );
          return null;
        }
        return {
          type: 'CHANNEL_SELECTED',
          channelId: selectedChannelId,
          isGreenListed: false,
          forwardOnly: !!poll,
        };
      }

      const shouldAutoForward = await transformerService.shouldAutoForward(parseForwardInfo(originalMessage));
      // A poll can't be transformed, and a thread's Quick post/Transform would send its first
      // message only: both can only be forwarded.
      const forwardOnly =
        extractMessageContent(originalMessage)?.type === 'poll' || (session.replyChainMessages?.length ?? 0) > 1;

      return { type: 'CHANNEL_SELECTED', channelId: selectedChannelId, isGreenListed: shouldAutoForward, forwardOnly };
    }
  ));

  // Custom text: typing one replaces the original text, so the session is parked in
  // TEXT_HANDLING until the reply arrives (see the custom text handler in forward.handler).
  bot.callbackQuery('custom_text:add', transitionCallback(
    'Error processing custom text. Please try again.',
    'Error in custom text callback',
    async ({ ctx, session }) => {
      await getSessionService().update(session._id.toString(), { waitingForCustomText: true });
      await ctx.editMessageText(
        '✍️ Reply to this message with your custom text.\n\n' +
          "It replaces the message's own text."
      );
      return null;
    }
  ));

  // Handle preset custom text selection
  bot.callbackQuery(/^custom_text:preset:(.+)$/, transitionCallback(
    'Error selecting preset text. Please try again.',
    'Error in custom text preset callback',
    async ({ ctx, session, originalMessage, match }) => {
      const presetId = match?.[1];
      if (!presetId) {
        await ErrorMessages.invalidSelection(ctx, 'preset');
        return null;
      }

      const preset = await CustomTextPreset.findById(presetId).lean();
      if (!preset) {
        await ctx.editMessageText('❌ Preset not found. It may have been deleted.');
        return null;
      }

      return {
        type: 'TEXT_CHOSEN',
        handling: 'remove',
        text: preset.text,
        knownNicknameUserId: await knownCredit(ctx, session, originalMessage),
      };
    }
  ));

  // Handle nickname selection
  bot.callbackQuery(/^select_nickname:(.+)$/, transitionCallback(
    'Error processing nickname selection. Please try again.',
    'Error in nickname selection callback',
    async ({ ctx, match }) => {
      const nicknameSelection = match?.[1];
      if (!nicknameSelection) {
        await ErrorMessages.invalidSelection(ctx, 'nickname');
        return null;
      }

      const userId = nicknameSelection === NICKNAME_NONE_KEY ? null : parseInt(nicknameSelection, 10);

      return { type: 'NICKNAME_SELECTED', userId };
    }
  ));

  // Keep the original text (as-is or quoted), or drop it entirely.
  bot.callbackQuery(/^text:(keep|remove|quote)$/, transitionCallback(
    'Error processing text handling. Please try again.',
    'Error in text handling callback',
    async ({ ctx, session, originalMessage, match }) => {
      const handling = match?.[1] as 'keep' | 'remove' | 'quote' | undefined;
      if (!handling) {
        await ErrorMessages.invalidSelection(ctx, 'text handling option');
        return null;
      }

      return { type: 'TEXT_CHOSEN', handling, knownNicknameUserId: await knownCredit(ctx, session, originalMessage) };
    }
  ));

  bot.callbackQuery('action:quick', transitionCallback(
    'Error processing quick post. Please try again.',
    'Error in quick post callback',
    ({ ctx, session, originalMessage }) => {
      const forwardInfo = parseForwardInfo(originalMessage);
      const content = extractMessageContent(originalMessage, session.mediaGroupMessages);
      const isTextOnly = content?.type === 'text' && (session.replyChainMessages?.length ?? 0) <= 1;

      // A proposer is always credited with their own nickname, even on quick post; the owner
      // keeps quick post's default (credit the forwarded source, if any).
      return {
        type: 'ACTION_SELECTED',
        action: 'quick',
        isTextOnly,
        fromUserId: creditUserId(session, ctx, forwardInfo.fromUserId),
      };
    }
  ));

  bot.callbackQuery('action:transform', transitionCallback(
    'Error processing transform. Please try again.',
    'Error in transform callback',
    async ({ ctx, session, originalMessage }) => {
      const forwardInfo = parseForwardInfo(session.originalMessage ?? originalMessage);

      return {
        type: 'ACTION_SELECTED',
        action: 'transform',
        fromUserId: forwardInfo.fromUserId,
        knownNicknameUserId: await knownCredit(ctx, session, originalMessage),
      };
    }
  ));

  bot.callbackQuery('action:forward', transitionCallback(
    'Error scheduling post. Please try again.',
    'Error in forward callback',
    async ({ ctx, session }) => {
      if (!session.selectedChannel) {
        await ErrorMessages.channelSelectionRequired(ctx);
        return null;
      }

      return { type: 'ACTION_SELECTED', action: 'forward' };
    }
  ));

  // Handle preview schedule button
  bot.callbackQuery(/^preview:schedule:(.+)$/, previewCallback(
    'Failed to schedule post. Please try again.',
    'Error in preview:schedule callback',
    async (c) => {
      const route = classifyScheduleConfirm(c.session);
      await SCHEDULE_CONFIRM[route](c, route);
    }
  ));

  // Flip the caption between above and below the media, editing the live preview so what
  // the user sees stays what gets posted.
  bot.callbackQuery(/^preview:textpos:(.+)$/, previewCallback(
    'Error changing text placement.',
    'Error in preview:textpos callback',
    async (c) => {
      const { ctx, session, sessionKey, sessionSvc, fromId } = c;

      if (await isStalePreviewTap(c)) return;

      const textAbove = !session.textAbove;
      await sessionSvc.update(sessionKey, { textAbove });
      // Keep the in-memory session in step with what was just saved, so the keyboard we
      // rebuild below reflects the new placement.
      session.textAbove = textAbove;

      const contentMessageId = session.previewContentMessageId;
      const resend = async () => {
        if (fromId) await deletePreviewMessages(ctx, fromId, session);
        await showPreview(ctx, sessionKey);
      };
      // Preview predates the in-place edit (or we can't address the chat): re-send it.
      if (!contentMessageId || !fromId) return resend();
      const content = await currentPreviewContent(session);
      // With an attribution, text above goes out as a rich message (text, media, then the
      // from/via line), and a message can't be edited into another kind.
      if (sendsAsRich(content, true)) return resend();

      // Only the placement changes, so edit the caption in place rather than tearing the
      // whole preview down — no flicker, and the message keeps its position in the chat.
      // Placement is a send-time flag, so the caption text itself is unchanged.

      await ctx.api.editMessageCaption(fromId, contentMessageId, {
        caption: content.text,
        parse_mode: 'HTML',
        show_caption_above_media: textAbove,
      });
      await ctx.editMessageReplyMarkup({
        reply_markup: previewKeyboardFor(session, sessionKey, content),
      });

      logger.info(`Text placement toggled for session ${sessionKey}`);
    }
  ));

  // Spoiler controls. Telegram cannot change has_spoiler in place — editMessageCaption
  // does not carry it and editMessageMedia cannot address a single album item — so every
  // one of these re-renders the preview rather than editing it.
  bot.callbackQuery(/^preview:spoilerall:(.+)$/, spoilerCallback(
    'Error in preview:spoilerall callback',
    (_c, content) => {
      // All on → turn everything off; anything off → turn everything on.
      const on = !spoilerSlots(content).every((slot) => slot.on);
      return { spoilers: nextSpoilers(content, () => on) };
    }
  ));

  // Opening or closing the per-item menu changes no media, only which buttons are shown,
  // so it edits the control message instead of re-sending the preview.
  bot.callbackQuery(/^preview:spoilermenu:(.+)$/, previewCallback(
    'Error changing spoiler.',
    'Error in preview:spoilermenu callback',
    async (c) => {
      const { ctx, session, sessionKey, sessionSvc } = c;

      if (await isStalePreviewTap(c)) return;

      const spoilerMenu = !session.spoilerMenu;
      await sessionSvc.update(sessionKey, { spoilerMenu });
      session.spoilerMenu = spoilerMenu;

      await ctx.editMessageReplyMarkup({
        reply_markup: previewKeyboardFor(session, sessionKey, await currentPreviewContent(session)),
      });

      logger.info(`Spoiler menu ${spoilerMenu ? 'opened' : 'closed'} for session ${sessionKey}`);
    }
  ));

  bot.callbackQuery(/^preview:spoiler:([^:]+):(\d+)$/, spoilerCallback(
    'Error in preview:spoiler callback',
    (c, content) => {
      const index = Number(Array.isArray(c.ctx.match) ? c.ctx.match[2] : NaN);
      return { spoilers: nextSpoilers(content, (slot) => (slot.index === index ? !slot.on : slot.on)) };
    }
  ));

  // Handle preview cancel button
  bot.callbackQuery(/^preview:cancel:(.+)$/, previewCallback(
    'Error cancelling preview.',
    'Error in preview:cancel callback',
    async (c) => {
      const { ctx, session, sessionKey, sessionSvc, fromId } = c;

      // A handed-off proposal is the owner's to cancel; a Cancel here from anyone else is a
      // stale proposer button on the same session. Ignore it instead of orphaning the
      // owner's preview and losing the proposal.
      if (session.proposalPending && fromId !== config.authorizedUserId) {
        await ctx.deleteMessage().catch(() => {});
        return;
      }

      await teardownPreviewMessages(c);

      // Edit sessions: a queued post stays untouched; a failed one (/failed) is dropped.
      if (session.editingPostId) {
        await sessionSvc.complete(sessionKey);
        const dropped = await new ScheduledPostRepository().deleteIfFailed(session.editingPostId);
        await ctx.reply(dropped ? '🗑 Failed post dropped. If replies were waiting on it, /failed lists them now.' : 'Edit cancelled.');
        logger.info(`Edit cancelled for session ${sessionKey}`);
        return;
      }

      await sessionSvc.complete(sessionKey);

      // Declining a proposal: tell the proposer (even if the owner had taken it over via Back).
      const declinedProposer = session.proposedByUserId;
      if (declinedProposer != null && declinedProposer !== config.authorizedUserId) {
        await ctx.api
          .sendMessage(declinedProposer, '❌ Your proposed post was declined.')
          .catch(() => {});
        await ctx.reply('Proposal declined.');
      } else {
        await ctx.reply('Cancelled. Forward a new message to start over.');
      }

      logger.info(`Preview cancelled for session ${sessionKey}`);
    }
  ));

  // Handle preview back button — returns to channel selection
  bot.callbackQuery(/^preview:back:(.+)$/, previewCallback(
    'Error going back.',
    'Error in preview:back callback',
    async (c) => {
      const { ctx, session, sessionKey, sessionSvc, fromId } = c;

      // A Back is only valid from a live preview. If the session already moved on — e.g. a
      // double-tapped "Back to adjust" that already re-homed it to CHANNEL_SELECT — ignore
      // the stale click instead of falling through and sending a duplicate prompt.
      if (session.state !== SessionState.PREVIEW) {
        await ctx.deleteMessage().catch(() => {});
        return;
      }

      // A Back from anyone but the owner on a handed-off proposal is a stale proposer button.
      // Ignore it instead of corrupting the owner's session state.
      if (session.proposalPending && fromId !== config.authorizedUserId) {
        await ctx.deleteMessage().catch(() => {});
        return;
      }

      // Owner clicked "Back to adjust" on a handed-off proposal: re-home it into the owner's
      // chat so the normal edit flow works. Re-forward the (single) original message to the
      // owner, hand the session over to the owner, and drop into channel selection. Back is
      // only offered for single-message proposals, so a plain forwardMessage suffices here.
      if (session.proposalPending && fromId === config.authorizedUserId) {
        const proposalMsg = session.originalMessage;
        if (!proposalMsg) {
          await ctx.reply('Cannot adjust: the original message is missing.');
          return;
        }

        // forwardMessage (not copyMessage) so a proposal that was itself forwarded from a
        // channel keeps its origin, and forward-action re-forwards it correctly.
        let ownerCopy: Message;
        try {
          ownerCopy = await ctx.api.forwardMessage(
            config.authorizedUserId,
            proposalMsg.chat.id,
            proposalMsg.message_id
          );
        } catch (err) {
          logger.warn('Could not re-forward proposal for adjust:', err);
          await ctx.reply(
            '⚠️ Could not open this proposal for editing (the original message may be unavailable). ' +
              'You can still Schedule or Cancel it.'
          );
          return;
        }

        await teardownPreviewMessages(c);

        // Re-home onto the owner-chat copy and hand ownership to the owner, keeping
        // proposedByUserId so attribution/promotion still target the proposer.
        await sessionSvc.updateState(sessionKey, SessionState.CHANNEL_SELECT, {
          ...CLEARED_SELECTIONS,
          originalMessage: ownerCopy,
          messageId: ownerCopy.message_id,
          chatId: config.authorizedUserId,
          userId: config.authorizedUserId,
          proposalPending: false,
        });

        const adjustChannels = await getActivePostingChannels();
        if (adjustChannels.length === 0) {
          await ctx.reply('⚠️ No posting channels configured.');
          return;
        }

        await ctx.api.sendMessage(config.authorizedUserId, '📍 Select target channel:', {
          reply_markup: createChannelSelectKeyboard(adjustChannels),
          reply_to_message_id: ownerCopy.message_id,
        });

        logger.info(`Proposal ${sessionKey} re-homed to owner for adjustment`);
        return;
      }

      await teardownPreviewMessages(c);

      // Edit sessions: reseed the edit from the stored post, as entering it from /queue does.
      // Clearing the selections outright would drop what the post already carries (placement,
      // spoilers) instead of restoring it. The session id stays put so the stale-tap guard
      // above still swallows a double-tapped Back.
      if (session.editingPostId) {
        if (!fromId) return;

        const [post, channels] = await Promise.all([
          new ScheduledPostRepository().findById(session.editingPostId),
          getActivePostingChannels(),
        ]);
        if (!post) {
          await sessionSvc.complete(sessionKey);
          await ctx.reply('⚠️ This post has left the queue — it was published or deleted.');
          return;
        }
        const blocker = editEntryBlocker(post, channels.length);
        if (blocker) {
          await sessionSvc.complete(sessionKey);
          await ctx.reply(blocker);
          return;
        }

        await sessionSvc.updateState(sessionKey, SessionState.CHANNEL_SELECT, {
          ...CLEARED_SELECTIONS,
          ...editSeed(post),
        });

        await ctx.api.sendMessage(fromId, '📍 Select target channel:', {
          reply_markup: createChannelSelectKeyboard(channels, flowCallbacks('edit', sessionKey)),
        });

        logger.info(`Edit back: re-showing channel select for session ${sessionKey}`);
        return;
      }

      const origMsg = session.originalMessage;

      // A reply to a published post has no channel to choose: back to its action step.
      const published = publishedReplyTarget(session);
      if (published) {
        if (!origMsg) return;
        await sessionSvc.updateState(sessionKey, SessionState.ACTION_SELECT, {
          ...CLEARED_SELECTIONS,
          selectedChannel: published.replyToChannelId,
        });
        await promptReplyAction(ctx, sessionKey, origMsg, false, (text, other) =>
          ctx.reply(text, { ...other, reply_to_message_id: origMsg.message_id })
        );
        logger.info(`Preview back for published reply ${sessionKey}`);
        return;
      }

      // Reset session back to channel selection state
      await sessionSvc.updateState(sessionKey, SessionState.CHANNEL_SELECT, CLEARED_SELECTIONS);

      // Re-send channel selection keyboard
      const postingChannels = await getActivePostingChannels();
      if (postingChannels.length === 0) {
        await ctx.reply('⚠️ No posting channels configured.');
        return;
      }

      if (!origMsg) return;

      await ctx.api.sendMessage(
        origMsg.chat.id,
        '📍 Select target channel:',
        {
          reply_markup: createChannelSelectKeyboard(postingChannels),
          reply_to_message_id: origMsg.message_id,
        }
      );

      logger.info(`Preview back for session ${sessionKey}`);
    }
  ));

  // Handle reply slot choice: together (same cycle as parent) or separated (own slot)
  bot.callbackQuery(/^reply_slot:(together|separated):(.+)$/, async (ctx: Context) => {
    try {
      await ctx.answerCallbackQuery().catch(() => {});

      const match = ctx.callbackQuery?.data?.match(/^reply_slot:(together|separated):(.+)$/);
      const mode = match?.[1] as 'together' | 'separated';
      const sessionId = match?.[2];

      if (!mode || !sessionId) {
        await ctx.editMessageText('❌ Invalid reply slot selection.');
        return;
      }

      const sessionSvc = getSessionService();
      const session = await sessionSvc.findById(sessionId);
      if (!session) {
        await ErrorMessages.sessionExpired(ctx);
        return;
      }

      await toReplyAction(ctx, session, { replyMode: mode });

      logger.debug(`Reply slot mode "${mode}" set for session ${sessionId}`);
    } catch (error) {
      await ErrorMessages.catchAndReply(
        ctx,
        error,
        'Error processing reply slot selection. Please try again.',
        'Error in reply_slot callback'
      );
    }
  });

}
