import { BATCH_CALLBACK_PATTERN } from '../../shared/constants/batch-callbacks.js';

export type NicknameStatus = 'confirmed' | 'unconfirmed';

// Max un-reviewed proposals an unconfirmed proposer may have outstanding at once.
export const MAX_PENDING_PROPOSALS = 3;

// Commands a non-owner may invoke. Every other command is owner-only.
export const NON_OWNER_COMMANDS: readonly string[] = ['start', 'help', 'setnickname'];

// Callbacks a non-owner's proposal can show, from content to handoff. Every other callback
// (queue, edit, sleep, interval, remove-channel, add-reply, reply slot, external reply,
// nickname choice, and any new button) is owner-only by default.
export const NON_OWNER_CALLBACK_PATTERNS: readonly RegExp[] = [
  BATCH_CALLBACK_PATTERN, // burst of forwards: forward.handler.ts flushBurst
  /^select_channel:[^:]+$/, // channel-select.keyboard.ts
  /^action:(quick|transform|forward)$/, // forward-action.keyboard.ts
  /^text:(keep|remove|quote)$/, // text-handling.keyboard.ts
  /^custom_text:add$/, // text-handling.keyboard.ts
  /^custom_text:preset:[^:]+$/, // text-handling.keyboard.ts
  /^preview:(schedule|cancel|back|textpos|spoilerall|spoilermenu):[^:]+$/, // preview-action.keyboard.ts
  /^preview:spoiler:[^:]+:\d+$/, // preview-action.keyboard.ts spoiler menu
];

// The owner may act on any session (handed-off proposals stay the proposer's); anyone else
// only on their own.
export function isOwnSessionOrOwner(session: { userId: number }, fromId: number | undefined, ownerId: number): boolean {
  return fromId !== undefined && (fromId === ownerId || session.userId === fromId);
}

export function isNonOwnerCallback(data: string | undefined): boolean {
  return !!data && NON_OWNER_CALLBACK_PATTERNS.some((p) => p.test(data));
}

export function normalizeNickname(name: string): string {
  return name.trim().toLowerCase();
}

export function isNicknameTakenIn(
  existing: ReadonlyArray<{ userId: number; nickname: string }>,
  name: string,
  exceptUserId?: number
): boolean {
  const target = normalizeNickname(name);
  return existing.some(
    (n) => normalizeNickname(n.nickname) === target && n.userId !== exceptUserId
  );
}

export function canAcceptProposal(
  status: NicknameStatus,
  pendingCount: number,
  max: number
): boolean {
  return status === 'confirmed' || pendingCount < max;
}

// "/SetNickname@bot Alex" -> "setnickname"; undefined when not a bot command.
export function parseCommandName(text: string | undefined): string | undefined {
  if (!text || !text.startsWith('/')) return undefined;
  const firstToken = text.slice(1).split(/\s+/)[0] ?? '';
  const withoutMention = firstToken.split('@')[0];
  return withoutMention ? withoutMention.toLowerCase() : undefined;
}

// Who to credit: the owner credits the content source; a proposer is always
// credited with their own nickname (their own userId).
export function resolveProposerCredit(
  isOwner: boolean,
  actingUserId: number,
  sourceKnownId: number | undefined
): number | undefined {
  return isOwner ? sourceKnownId : actingUserId;
}
