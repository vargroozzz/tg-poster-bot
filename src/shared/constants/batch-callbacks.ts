/** Callback prefixes for the "N posts arrived together" prompt shown after a burst of forwards. */
export const BATCH_TOGETHER = 'batch_together';
export const BATCH_SEPARATE = 'batch_separate';

/** Groups: [1] choice, [2] user id, [3] first message id. */
export const BATCH_CALLBACK_PATTERN = new RegExp(`^(${BATCH_TOGETHER}|${BATCH_SEPARATE}):(\\d+)_(\\d+)$`);
