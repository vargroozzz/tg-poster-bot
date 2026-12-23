import { Context } from 'grammy';
import { bot } from '../../bot.js';
import { config } from '../../../config/index.js';
import { logger } from '../../../utils/logger.js';
import { ErrorMessages } from '../../../shared/constants/error-messages.js';
import {
  REMOVE_CHANNEL_CANCEL,
  REMOVE_CHANNEL_PATTERN,
} from '../../../shared/constants/remove-channel-callbacks.js';
import {
  findPostingChannel,
  removePostingChannel,
} from '../../../database/models/posting-channel.model.js';
import { QueueService } from '../../../core/queue/queue.service.js';
import { channelLabel } from '../../../shared/helpers/channel.helper.js';

const queueService = new QueueService();
const inFlightRemovals = new Set<string>();

export function registerRemoveChannel(): void {
  bot.callbackQuery(REMOVE_CHANNEL_PATTERN, async (ctx: Context) => {
    if (ctx.from?.id !== config.authorizedUserId) {
      logger.warn(
        `Unauthorized removechannel callback from user ${ctx.from?.id} (@${ctx.from?.username})`
      );
      await ctx
        .answerCallbackQuery({ text: '⛔️ You are not authorized to do this.', show_alert: true })
        .catch(() => {});
      return;
    }

    const match = ctx.match as RegExpExecArray | undefined;
    const action = match?.[1];
    const channelId = match?.[2];
    if (!action || !channelId) return;

    try {
      if (action === REMOVE_CHANNEL_CANCEL) {
        await ctx.answerCallbackQuery().catch(() => {});
        const channel = await findPostingChannel(channelId);
        const text = channel
          ? `Cancelled. ${channelLabel(channel)} and its queue were not changed.`
          : `⚠️ Channel ${channelId} was already removed. Nothing was changed.`;
        await ctx.editMessageText(text);
        return;
      }

      if (inFlightRemovals.has(channelId)) {
        await ctx
          .answerCallbackQuery({ text: 'Removal is already in progress.' })
          .catch(() => {});
        return;
      }

      inFlightRemovals.add(channelId);
      try {
        await ctx.answerCallbackQuery().catch(() => {});

        const channel = await findPostingChannel(channelId);
        if (!channel) {
          await ctx.editMessageText(
            `⚠️ Channel ${channelId} was already removed. Nothing was changed.`
          );
          return;
        }

        // Delete queued posts first so a failure halfway leaves the channel visible
        // in /queue and /listchannels and keeps /removechannel repeatable.
        const deletedBefore = await queueService.deleteChannelQueue(channelId);
        const removed = await removePostingChannel(channelId);
        if (!removed) {
          const suffix =
            deletedBefore > 0
              ? ` (${deletedBefore} remaining queued post${deletedBefore === 1 ? '' : 's'} deleted)`
              : '';
          await ctx.editMessageText(`⚠️ Channel ${channelId} was already removed${suffix}.`);
          return;
        }

        // Sweep any post scheduled into the channel between deleteChannelQueue and removePostingChannel.
        const deletedAfter = await queueService
          .deleteChannelQueue(channelId)
          .catch((error: unknown) => {
            logger.error(`Failed post-removal queue sweep for channel ${channelId}:`, error);
            return 0;
          });

        const totalDeleted = deletedBefore + deletedAfter;
        const label = channelLabel(channel);
        const deletedText =
          totalDeleted === 0
            ? 'no queued posts were left to delete'
            : `${totalDeleted} queued post${totalDeleted === 1 ? '' : 's'} deleted`;

        await ctx.editMessageText(`✅ Channel ${label} removed (${deletedText}).`);
        logger.info(
          `Posting channel ${channelId} removed by user ${ctx.from.id} (${totalDeleted} queued posts deleted)`
        );
      } finally {
        inFlightRemovals.delete(channelId);
      }
    } catch (error) {
      await ErrorMessages.catchAndReply(
        ctx,
        error,
        'Error removing channel. Please try again.',
        'removechannel callback'
      );
    }
  });
}
