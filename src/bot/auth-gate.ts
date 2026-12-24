import type { Context, NextFunction } from 'grammy';
import { logger } from '../utils/logger.js';
import { parseCommandName, NON_OWNER_COMMANDS, isNonOwnerCallback } from '../core/proposals/proposal.js';

// Auth middleware. The owner may do anything. Non-owners (proposers) may send content to
// propose, use only the allowlisted commands and tap only the proposal-flow callbacks;
// every other command and callback, and every widget query, is owner-only.
export function createAuthGate(ownerId: number) {
  return async (ctx: Context, next: NextFunction): Promise<void> => {
    if (!ctx.from) {
      return;
    }

    if (ctx.from.id !== ownerId) {
      // grammy's bot.command() matches a leading /command in text OR caption, so the gate
      // must inspect both — otherwise a non-owner could smuggle an admin command in a
      // media caption (e.g. a photo captioned "/addchannel ...") past this check.
      const command = parseCommandName(ctx.message?.text ?? ctx.message?.caption);
      if (command && !NON_OWNER_COMMANDS.includes(command)) {
        logger.warn(`Unauthorized command "/${command}" from user ${ctx.from.id} (@${ctx.from.username})`);
        await ctx.reply('⛔️ You are not authorized to use this command.');
        return;
      }

      const callback = ctx.callbackQuery;
      if (callback && !isNonOwnerCallback(callback.data)) {
        // In the text, not as metadata: the log format prints only the message.
        logger.warn(
          `Unauthorized callback from user ${ctx.from.id} refused (chat ${callback.message?.chat.id}, message ${callback.message?.message_id})`
        );
        await ctx.answerCallbackQuery({ text: '⛔️ Not authorized.' }).catch(() => {});
        return;
      }

      // Every widget is the owner's.
      if (ctx.widgetQuery) {
        logger.warn(`Unauthorized widget query from user ${ctx.from.id} refused`);
        await ctx.answerWidgetQuery({ data: JSON.stringify({ error: '⛔️ Not authorized.' }) }).catch(() => {});
        return;
      }
    }

    await next();
  };
}
