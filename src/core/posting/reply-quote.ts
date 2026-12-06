import type { IScheduledPost } from '../../database/models/scheduled-post.model.js';

// Content types whose text is actually shown in the channel (stickers, dice, polls… aren't).
const QUOTABLE_TYPES = ['text', 'photo', 'video', 'document', 'animation', 'voice', 'audio', 'media_group', 'rich'];

/**
 * Why a reply to this post can't quote it, or undefined when it can. A quote must be text found
 * in the replied-to message (ReplyParameters.quote), and a forwarded album/thread is replied to
 * via its first message, which may not hold the text.
 */
export function quoteBlocker(
  post: Pick<IScheduledPost, 'content' | 'action' | 'originalForward'>
): 'no_text' | 'bulk_forward' | undefined {
  // A rich post's text lives in its blocks, so it is quotable even without custom text.
  const hasText = !!post.content.text || post.content.type === 'rich';
  if (!hasText || !QUOTABLE_TYPES.includes(post.content.type)) return 'no_text';

  const origin = post.originalForward;
  return post.action === 'forward' &&
    ((origin.mediaGroupMessageIds?.length ?? 0) > 1 || (origin.replyChainMessageIds?.length ?? 0) > 1)
    ? 'bulk_forward'
    : undefined;
}
