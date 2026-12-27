# Telegram Channel Poster Bot - Developer Guide

## Workflow Notes

- Do NOT commit design docs or implementation plans. Write them to disk if needed but skip the commit — execution follows immediately.
- Delete the design doc or plan once the work it describes has shipped. They are scratch for the session, not artifacts to keep around.
- After completing any code change, always commit and push without waiting to be asked.

## Code Style

- **Declarative over imperative**: prefer expressions over statements. Use `.map()`, `.filter()`, spread, and ternaries instead of `for`/`forEach` + `push`.
- **Immutable by default**: never mutate arrays or objects in place. Use `.toSorted()`, `.toReversed()`, spread (`[...a, b]`), or `Object.assign({}, ...)` instead.
- **`??` over `||`**: use nullish coalescing when the intent is "fallback on null/undefined". Reserve `||` for actual boolean-falsy logic.
- **Named constants for magic strings**: any string used as a discriminant or key in more than one file must be extracted to an exported `const`.

## Checking Render Logs (MCP)

Use the Render MCP tools to check production logs without leaving the session:

```
1. mcp__render__list_workspaces          — list available workspaces
2. mcp__render__select_workspace         — select "My Workspace" (id: tea-d0ea6jhr0fns73cu3gj0)
3. mcp__render__list_services            — find the service id (tg-poster-bot: srv-d653fplum26s73bjd9ug)
4. mcp__render__list_logs                — fetch logs for that service id
```

Example log query for recent errors:
```json
{
  "resource": ["srv-d653fplum26s73bjd9ug"],
  "type": ["app"],
  "text": ["error", "Error"],
  "limit": 50
}
```

## Project Overview

The bot schedules Telegram channel posts with automatic attribution. One owner (`AUTHORIZED_USER_ID`)
curates content from users and channels and schedules it to their channels; anyone else can only propose
posts, which the owner reviews.

1. A message arrives (webhook in production, long polling locally) and starts a session, stored in MongoDB for 24 h.
2. The sender picks a channel, transform or forward, the text and the credit, then confirms a preview.
3. `PostSchedulerService` takes the channel's next free slot and saves a `ScheduledPost` (`pending`).
4. `PostWorkerService` runs every 30 s and publishes the due posts.
5. The post becomes `posted` or `failed`.

- Setup, running, commands: `README.md`
- Environment variables, deployment, keep-awake, troubleshooting, debugging queries: `docs/operations.md`
- Before committing: `npm run build`, `npm run lint`, `npx vitest run` (`npm test` stays in watch mode)

## Key Architecture Decisions

### Scheduling: our own worker, not Telegram's

The Bot API's `schedule_date` doesn't work for channels (it posts at once), so posts wait in MongoDB and
`src/services/post-worker.service.ts` publishes them with the regular API.

- **Slots** (`src/utils/time-slots.ts`): each channel has an interval of 15, 30 (default) or 60 minutes
  (`/interval`), counted from the top of the hour; slots fall one second past (hh:30:01). A new post goes
  after the channel's last queued one, so gaps aren't filled. `/sleep` hours are skipped. Times are stored in
  UTC; slots are calculated in Kyiv time.
- **Errors**: a network error, 429 or Telegram 5xx leaves the post `pending`, retried every cycle for
  ~10 min. Any other error fails it at once. A failed post fails its waiting replies, and the owner is told.
  `/failed` requeues or deletes any failed post; replies that failed with their parent come back with it.
- **Missing reply target / forward-and-reply**: a bot can reply only to a message in a chat it's a member
  of, public channels included (`have_message_access` in Telegram's Bot API server requires membership for
  channels and supergroups even when addressed by `@username`). When the owner sends a message with
  `external_reply`, `resolveExternalReply` (`src/core/posting/external-reply.ts`) checks membership in the
  replied-to chat and its channel `origin`:
  - If the bot is a member of either, the post stays a real reply with no forward.
  - Otherwise, if the source has a public `@username`, it probes `forwardMessage` into the owner's PM; if
    protected content is reported, or the bot can't reach it (private channel or non-member public channel),
    it asks the owner before scheduling to forward the original post (or tap **Publish without original** /
    **Cancel** — no silent bare reply).
  - Confirming schedules two posts in one slot (`scheduleForwardAndReply`): the original post as an
    `action: 'forward'` slot holder, and the owner's post as its same-slot reply (`parentPostId`,
    `sameSlot: true`, quote promoted to `replyQuote`). Queue, delete, shift, `/failed`, and retries handle
    the pair without re-forwarding the original.
  - Non-owner proposals stay untouched; already-queued posts still fall back through `replyParameters` →
    `replyParameters.origin` → bare send in `post-publisher.service.ts` (`allow_sending_without_reply`
    doesn't help: Telegram ignores it for a reply in another chat).
- **Double posts**: each due post (and each same-slot reply) is atomically claimed (`pending → publishing`
  with `publishingAt`) before sending, so overlapping instances during a deploy never publish the same post
  twice, and a post in flight cannot be edited, deleted, or moved while its slot stays held. After a send
  succeeds, writing `posted` is retried on transient DB errors without ever resending; on shutdown the worker
  waits up to 25 s (within Render's 30 s SIGTERM window) for the running cycle before MongoDB closes. A stale
  claim (> 5 min, past deploy overlap) is never resent automatically: it moves to `failed` (with its waiting
  replies) and the owner is told it may or may not have gone out so they can check the channel before using
  `/failed`. Each cycle also repairs `waiting_parent` replies left behind if a crash happened after their parent
  was marked `posted`. A transient send error (network, 429, 5xx) releases the claim back to `pending` so it
  can still retry for ~10 min, so a request that timed out after reaching Telegram can still double-post in
  that rare case. The API-level retry (`src/bot/retry-on-network-error.ts`) covers only deletes and
  private-chat messages, never channel posts.

### Attribution

Built in `src/core/attribution/attribution.ts`, for transformed posts only:

| Source | Attribution |
|---|---|
| Green-listed channel | none |
| Red-listed channel | `via <nickname>`, or none: never the channel |
| Other channel, with a public link | `from <nickname> via <channel link>`, or `via <channel link>` |
| Other channel, no link | `via <nickname>`, or none |
| User, or original content | `via <nickname>`, or none |

- Nicknames (`user-nickname.model.ts`) are the owner's names for people. The credit step also shows for original
  content, and is skipped when the source has a known nickname.
- Green-listed channels and the bot's own posting channels are forwarded without the action choice
  (`shouldAutoForward`), but still go through the preview.
- **Forward** uses `forwardMessage`, which keeps Telegram's "Forwarded from"; an album or thread needs
  `forwardMessages`, or only its first message goes. **Transform** sends the content as a new message.

### Proposals

A non-owner sets a name with `/setnickname` and sends content through the same flow; confirming hands the preview
to the owner. Until the owner has confirmed the nickname, a proposer can have 3 proposals pending. Non-owners get only
the commands in `NON_OWNER_COMMANDS` and the buttons in `NON_OWNER_CALLBACK_PATTERNS`; the gate refuses every
other callback, so a new button is owner-only until its pattern is added there. An allowed callback that loads a
session by id must also check `isOwnSessionOrOwner`.

**Files:** `src/core/proposals/proposal.ts`, `src/bot/auth-gate.ts` (command and callback gate), `handoffToOwner` in
`src/bot/handlers/callbacks/scheduling.ts`

### Replies to Queued Posts

Every reply is a `ScheduledPost` of its own. A reply to a queued post waits for it
(`parentPostId`, `status: 'waiting_parent'`); when the parent publishes, the worker fills in
`replyToChannelId`/`replyToMessageId` and flips it to `pending`. A parent that fails fails its
waiting replies, recursively.

When the reply is made, the owner picks its slot:
- **📎 Same slot as parent** (`sameSlot: true`): the reply holds no slot. It goes out right after
  its parent, in the same worker cycle (`findDueSameSlotReplies`). `slotPostId` names the
  nearest ancestor that holds a slot, and the reply mirrors that post's `scheduledTime`.
  The unique slot index `{scheduledTime, targetChannelId}` is partial on `sameSlot: false`,
  so slot holders must store `sameSlot: false`. Queries that allocate or move slots
  (`findNextAvailableSlot`, shift, repack) filter on `HOLDS_SLOT`, and move followers through
  `slotPostId` (`moveSlot`).
- **⏭ Next available slot**: a slot of its own in its channel, never before its parent
  (`notBefore`).

A parent that already went out (or failed) has no slot to share: the slot step is skipped and
the reply takes its own slot (`offersSameSlot`, `src/bot/keyboards/reply-slot.keyboard.ts`).
❝ Add quoted reply is offered only when the parent has text to quote (`quoteBlocker`,
`src/core/posting/reply-quote.ts`).

Deleting a post with same-slot replies asks "keep them" (the default) or "delete them too".
- A kept reply takes the freed slot: the first one in the post's channel, or else the first
  one takes the next free slot in its own channel. It answers what the deleted post answered.
- Separated replies keep the earlier rules (`releaseOrphanedReplies`).

Migration `003-same-slot-replies` backfills `sameSlot`, swaps the index, and converts the old
embedded together-replies into posts. It is idempotent and runs on every startup.

**Files:** `src/database/repositories/scheduled-post.repository.ts`,
`src/core/queue/queue.service.ts` (`deleteAndCascade`), `src/services/post-worker.service.ts`

### Replies to Published Posts

A queued post gets replies via 💬 Add reply (the reply waits for its parent, or rides along
with it). A post **already published** in a posting channel is addressed by its link instead:

1. The owner sends a message that is only the post's link (`t.me/<username>/<id>` or
   `t.me/c/<internal id>/<id>`, as "Copy post link" gives it). `findLinkedPost` matches it
   against active posting channels; a link to any other channel is scheduled as a normal post.
2. The bot forwards the post to the owner (this checks it exists; an unknown id gets an error
   and no session; a protected channel's post just isn't shown) and creates a reply session with `replyToChannelId`/`replyToMessageId` (no
   `replyParentPostId`). Quote-replying to that forward quotes the post. The link check runs
   before the pending-reply check, so it replaces a 💬 Add reply still waiting for content.
3. The next message is the reply content. Channel and slot need no choice: the reply goes in
   the post's channel, in its own slot. The flow continues at Quick post / Transform (no
   Forward, as for every reply).
4. On confirm, route `reply-published` schedules the post and sets `replyToChannelId`/
   `replyToMessageId` on it; the publisher already threads those as `reply_parameters`.

Owner-only: reply routes schedule directly, without a proposer's handoff for review.

**Files:**
- `src/utils/post-link.ts` - Post link parsing (`findLinkedPost`)
- `src/bot/handlers/callbacks/reply.ts` - `startPublishedReply`, 💬 Add reply
- `src/bot/handlers/forward.handler.ts` - `handleReplyContent`, `promptReplyAction`

### Rich Messages (Bot API 10.1+)

Telegram's rich messages (headings, lists, tables, media between paragraphs) are a separate
message kind, sent with `sendRichMessage`; captions can't hold them. The bot uses them twice:

- **Rich source posts**: a forwarded or original rich post becomes content `type: 'rich'`, its
  blocks converted for resending (`toInputRichBlocks`). Transform sends custom text, then the
  source's blocks, then the attribution. Its own text lives in the blocks, so the text step
  offers only "No text" / custom text, as for a captionless photo.
- **Text above + attribution**: `show_caption_above_media` moves the whole caption, from/via line
  included. When the text goes above and the post has an attribution, it's sent as a rich
  message instead: text, the media (an album as a collage), then the attribution.
  `sendsAsRich` decides; `content.attribution` (the tail of `text`, set by `transformContent`)
  is what lets the sender split them. Toggling text placement re-sends the preview then, since
  a message can't be edited into another kind.

**Files:** `src/core/sending/rich.ts` (block conversion, HTML → rich blocks),
`src/core/sending/media-sender.service.ts` (`sendsAsRich`, `richBlocksFor`, `sendAll`)

### Sleep Dial (widget, Bot API 10.4+)

`/sleep` sends the owner a widget: one HTML/JS page on a 24-hour dial. If Telegram refuses the widget, they get
the button message instead; apps that can't draw widgets show only the caption, so **Use buttons** sits under it.

- The page sends a `widget_query`: `get` when it appears, `save:<start>:<end>` or `off` on a tap.
  `handleSleepDialQuery` validates, saves and always answers, then updates `chat_data` and the caption in the background.
- Limits: private chats only, no network in the page, page 32 KB (4 KB compressed), `chat_data` and answers 1 KB,
  a request 64 bytes, an answer within 15 s. Vertical drags scroll the chat, so hours are tapped.
- A sent dial keeps the page it was sent with; `/sleep` sends the current one.
- `setWebhook` passes `allowed_updates: []` (all default types): leaving it out keeps the previous list.
- To try it: `/sleep` in the private chat with the bot, or `SLEEP_DIAL_HTML` in a headless browser with a stubbed
  `window.TelegramWidget` (`chatData`, `request`, `onEvent`, `HapticFeedback`).

**Files:** `src/bot/sleep-dial.page.ts` (the page), `src/bot/sleep-dial.ts` (sending, queries),
`src/utils/sleep-window.ts` (validation, saving)

### Queue Map (widget)

`/queue` sends the owner a widget: one channel and one day, a cell per slot (filled, empty, asleep). If it can't be
built or sent, they get the channel list instead; **Use the list** under the map opens the same list.

- The page sends `map:day:<channel>:<yyyymmdd>` when it appears and every 15 s while on screen, and
  `map:open:<channel>:<epoch minute>:<tag>` on a tap: the post's preview arrives as a normal message.
- `buildQueueMap` makes the view, which must fit in 1 KB with 100 full cells (15-minute slots on the 25-hour
  October day). So a cell has one character, plus a 4-character tag of its post's id if it's filled.
- Cells get finer than the channel's interval when posts sit off its grid. A same-slot reply is counted in its
  parent's cell, or outlined when the parent is in another channel.
- Both widgets' handlers get every `widget_query` and pass on what isn't theirs: the map's start with `map:`.

**Files:** `src/bot/queue-map.page.ts` (the page), `src/bot/queue-map.ts` (sending, queries),
`src/core/queue/queue-map.ts` (the view), `src/bot/widget-query.ts` (answering in time, shared with the dial)

## Flow Diagrams

### Scheduling a message

`src/core/session/session-state-machine.ts` holds the transitions, `src/bot/handlers/callbacks/` the buttons.

```
1. Content arrives. Album items are buffered for 1 s. Forwards arriving within 1 s of each other
   ask 📦 Together (one thread post) / ✂️ Separately: Telegram drops reply links on forwards,
   so arrival time is all there is to group by
2. Pick the channel
3. Green-listed source, own channel, poll or thread → forward, go to 7
   (Quick post/Transform would publish only a thread's first message)
4. Pick the action:
   ⚡ Quick post → transform without the text and credit steps; a text post keeps its text,
      a media post loses its caption → 7
   ✨ Transform → 5 (not for content that can't hold a caption, see `holdsText`)
   ➡️ Forward → 7 (not for replies)
5. Text, one tap: keep / wrap in quote / a preset / ✍️ Add text / remove.
   Custom text replaces the original
6. Credit: a nickname or none (skipped when known)
7. Preview: text above or below the media, spoilers, ✅ Schedule, ⬅️ Back, ❌ Cancel
8. The post takes the channel's next slot
```

### Post status

```
waiting_parent → pending ⇄ publishing → posted
       └────────────┴──────────┴──────→ failed → pending (/failed)
```

## Pitfalls

- `parse_mode` is always `HTML`: blockquotes need it. Escape text you insert.
- Don't bypass the types: ESLint rejects `any`, and grammy types the whole Bot API.
- `parseForwardInfo` never returns null. For original content it holds only `messageId` and `chatId`; test
  `fromChannelId`/`fromUserId` to tell a forward.
- A text handler must call `next()` for messages that aren't its own, or they never reach the main content handler.
- Keep the `findByMessage` check before creating a session: Telegram redelivers updates, and two instances
  run during a deploy.
- Telegram redelivers an update whose webhook handler takes over 10 s. Run long work in the background, as `/failed` does.
- Mongoose drops `undefined` in updates. To clear a field, `$unset` it (`updatePost`).
- Log with `logger` (`src/utils/logger.ts`), ids rather than message content. Never log the
  cause inside a grammy `HttpError` (`error.error`): its message holds the request URL, and with it the bot token.

## Key Files

- `src/index.ts` - Startup: database, migration, commands, webhook or polling, worker, `/health`
- `src/bot/bot.ts`, `src/bot/webhook.ts` - Bot instance and access gate; webhook
- `src/bot/handlers/forward.handler.ts` - Incoming content: buffering, batches, post links, reply content
- `src/bot/handlers/callbacks/` - Inline buttons: `scheduling`, `queue` (and edit), `reply`, `interval`, `sleep`
- `src/bot/handlers/command.handler.ts` - All commands
- `src/bot/sleep-dial.ts`, `src/bot/sleep-dial.page.ts` - The `/sleep` widget
- `src/bot/queue-map.ts`, `src/bot/queue-map.page.ts` - The `/queue` widget
- `src/core/session/` - Sessions, state machine, `preview-route.ts` (what confirming a preview does)
- `src/core/preview/` - Preview content and sending
- `src/core/posting/` - `post-scheduler.service.ts` (slots), `post-publisher.service.ts` (publishes one post)
- `src/core/queue/` - Queue: delete, shift, repack, preview
- `src/core/sending/` - `media-sender.service.ts`, `rich.ts`, `spoilers.ts`
- `src/core/attribution/attribution.ts`, `src/services/transformer.service.ts` - Attribution, and its facade
- `src/services/post-worker.service.ts` - Publishes due posts
- `src/database/models/`, `src/database/repositories/` - Schemas (`scheduled-post.model.ts` first) and queries
- `src/utils/` - `time-slots.ts`, `post-interval.ts`, `sleep-window.ts`, `message-parser.ts`, `post-link.ts`
- `src/shared/di/container.ts` - DI container
