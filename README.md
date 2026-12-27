# Telegram Channel Poster Bot

A Telegram bot that helps schedule channel posts with automatic attribution. Forward messages from any source, and the bot will schedule them to your channel at the next available time slot (every 15, 30 or 60 minutes, in Europe/Kyiv time).

## Features

- 📅 **Automatic Scheduling** - Each post takes its channel's next slot, every 15, 30 or 60 minutes (`/interval`)
- ⏰ **Cron-Based Publishing** - Background worker posts messages at scheduled time (independent of Telegram's Bot API limitations)
- 📍 **Per-Message Channel Selection** - Choose destination channel for each post via inline buttons
- 📢 **Multi-Channel Support** - Manage multiple posting channels, select target for each message
- 📝 **Text Handling Options** - Keep, remove, or wrap text in blockquotes for each post
- ✨ **Smart Attribution** - Automatically adds custom nicknames or channel links to transformed posts
- 👤 **Custom User Nicknames** - Set friendly names for users (e.g., "My Best Friend" instead of @username)
- 💾 **Custom Text Presets** - Save reusable text snippets and apply them quickly
- 📋 **Queue Management** - See the queue as a map of slots by channel and day, or as a list, and manage it (`/queue`)
- 🌙 **Sleep Window** - Suppress scheduling during configured quiet hours (`/sleep`)
- 👁 **Preview Before Scheduling** - See the transformed post before committing
- 🟢 **Green List** - Auto-forward posts from trusted channels without prompting
- 🔴 **Red List** - Omit channel attribution when transforming posts from specific channels
- 🔒 **One Owner** - Only the owner schedules posts; others can propose posts for the owner to review
- 📦 **Supports Multiple Media Types** - Text, photos, videos, documents, and animations
- 💬 **Reply-Driven UX** - Reply to forwarded messages with commands (no need to look up IDs)

## How It Works

1. Add your posting channels with `/addchannel <channel_id>` (bot must be admin)
2. Send or forward a message to the bot
3. **Select which channel** to post to
4. **Choose the action**: ⚡ Quick post, ✨ Transform or ➡️ Forward (a post from a green-listed source is always forwarded)
5. For Transform, **choose the text** (keep, quote, replace or remove) and who to credit
6. Check the **preview** and tap ✅ Schedule: the post takes the channel's next slot
7. A **background worker** checks every 30 seconds and publishes the posts that are due

## Setup

### Prerequisites

- Node.js 20+ and npm
- MongoDB Atlas account (or local MongoDB)
- Telegram Bot Token (from @BotFather)
- Your Telegram user ID

### Installation

1. Clone the repository:

```bash
cd tg_poster_bot
```

2. Install dependencies:

```bash
npm install
```

3. Create `.env` file (copy from `.env.example`):

```bash
cp .env.example .env
```

4. Configure environment variables in `.env`:

```env
BOT_TOKEN=your_bot_token_from_botfather
MONGODB_URI=mongodb+srv://username:password@cluster.mongodb.net/tg_poster_bot
AUTHORIZED_USER_ID=123456789
NODE_ENV=development
TZ=Europe/Kyiv
```

### Getting Your IDs

**Bot Token:**

1. Message @BotFather on Telegram
2. Create a new bot with `/newbot`
3. Copy the token

**User ID:**

1. Message @userinfobot on Telegram
2. Copy your user ID

**Adding Posting Channels:**
After starting the bot:

1. Add your bot as an administrator to your channel(s) with permission to post messages
2. Use `/addchannel <channel_id>` to register each channel
3. Bot will verify it has admin access before adding

### Running

**Development:**

```bash
npm run dev
```

**Production:**

```bash
npm run build
npm start
```

**Checks:**

```bash
npm run lint
npx vitest run   # npm test stays in watch mode
```

Environment variables, deployment and troubleshooting: [docs/operations.md](docs/operations.md).

## Commands

### Channel Management

- `/addchannel <channel_id>` - Add a channel where you want to post (bot must be admin)
- `/removechannel <channel_id>` - Remove a posting channel
- `/listchannels` - Show all posting channels and green/red lists

### Attribution Control

- `/addgreen <channel_id>` - Add source channel to green list (auto-forward)
- `/addred <channel_id>` - Add source channel to red list (omit channel reference)
- `/remove <channel_id>` - Remove channel from green/red lists
- `/addnickname <user_id> <nickname>` - Set custom nickname for a user
- `/removenickname <user_id>` - Remove user's custom nickname
- `/listnicknames` - Show all configured user nicknames
- `/getid [@username]` - Show your ID, a @username's, or (as a reply) the author's or channel's
- `/setnickname <nickname>` - For people other than the owner: set your name, needed to propose posts

### Schedule / Queue

- `/status` - Show pending scheduled posts (count and next 5)
- `/queue` - Map of the posting slots by channel and day; tap a filled one for its post, or use the list
- `/failed` - Requeue or delete posts that failed to publish
- `/interval` - Set a channel's post interval (15, 30 or 60 minutes)
- Send a post's link (`t.me/<username>/<id>` or `t.me/c/<id>/<id>`) - Reply to a post already published in your channel

### Sleep Window

- `/sleep` - View or set quiet hours on a dial, or with buttons (posts won't be scheduled during this window)

### Custom Text Presets

- `/addpreset <label> | <text>` - Save a reusable text preset
- `/listpresets` - Show all presets with their IDs
- `/removepreset <id>` - Delete a preset by ID

### Reply-Driven Commands

You can reply to any forwarded message with these commands (no need to provide IDs):

- Reply with `/addgreen` - Add the source channel to green list
- Reply with `/addred` - Add the source channel to red list
- Reply with `/remove` - Remove the source channel from lists
- Reply with `/addnickname <nickname>` - Set nickname for the user who forwarded the message
- Reply with `/removenickname` - Remove nickname for the user

### Help

- `/start` - Welcome message
- `/help` - Usage instructions

## Attribution Rules

### Green List

If a channel is green-listed, its posts are forwarded as-is: you pick the channel and confirm the preview.

### Transform Action

- **From channel (not red-listed) with message link:** Adds `via [Channel Name](link)`, or `from Custom Nickname via [Channel Name](link)`
- **From channel (not red-listed) without message link:** Adds `via Custom Nickname` if you credit someone
- **From channel (red-listed):** Omits channel reference, adds `via Custom Nickname` if you credit someone
- **From a user, or your own content:** Adds `via Custom Nickname` if you credit someone

### Text Handling

When a message has text/caption, you can choose:

- **Keep text** - Leave text as-is
- **Remove text** - Remove all text/caption
- **Wrap in quote** - Wrap text in Telegram blockquote
- **Preset / Add text** - Replace it with a saved or typed text

### Forward As-Is Action

Posts the message exactly as received, keeping Telegram's "Forwarded from".

## Architecture

- **Grammy** - Modern Telegram bot framework
- **MongoDB + Mongoose** - Cloud persistence with schema validation
- **Background Worker** - Cron-based post publishing (runs every 30 seconds)
- **date-fns-tz** - Timezone-aware scheduling (Europe/Kyiv)
- **Winston** - Structured logging
- **Zod** - Configuration validation
- **HTTP Health Check** - Endpoint for deployment monitoring

## Project Structure

```
src/
├── index.ts                         # Entry point
├── config/                          # Configuration and validation
├── bot/
│   ├── bot.ts                       # Grammy bot instance
│   ├── handlers/                    # Message and callback handlers
│   └── keyboards/                   # Inline keyboards
├── core/
│   ├── attribution/attribution.ts   # Attribution string building
│   ├── posting/                     # Scheduler and publisher services
│   ├── preview/                     # Preview generation and sending
│   ├── queue/                       # Queue listing and management
│   ├── sending/                     # Media sending abstraction
│   ├── session/                     # Session state machine and service
│   └── transformation/              # Text transformation utilities
├── services/
│   ├── post-worker.service.ts       # Background worker for publishing posts
│   ├── scheduler.service.ts         # Schedule slot helpers
│   └── transformer.service.ts       # Attribution logic facade
├── shared/
│   ├── di/container.ts             # DI container
│   ├── helpers/                    # Shared helpers (nickname, validation)
│   └── constants/                  # Shared constants
├── database/
│   ├── connection.ts               # MongoDB connection
│   ├── models/                     # Mongoose schemas
│   └── repositories/               # Data access layer
├── types/                           # TypeScript type definitions
└── utils/
    ├── logger.ts                    # Winston logger
    ├── time-slots.ts                # Time slot calculation
    ├── sleep-window.ts              # Sleep window feature
    └── message-parser.ts            # Forward info extraction
```

## License

ISC
