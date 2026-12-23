# Operations

Installing and running locally, and the command list: [README.md](../README.md).

## Environment variables

Validated at startup by `src/config/schema.ts`, except `PORT` and `WEBHOOK_URL`, which `src/index.ts`
reads directly. In production they are set in the Render dashboard; `.env` is for local runs and stays
out of git.

| Variable | What |
|---|---|
| `BOT_TOKEN` | From @BotFather. If it leaks, revoke it there and generate a new one |
| `MONGODB_URI` | MongoDB Atlas connection string |
| `AUTHORIZED_USER_ID` | The owner's Telegram user id (@userinfobot tells you yours). Everyone else can only propose posts |
| `NODE_ENV` | `development` (default), `production` or `test`. `production` logs from `info`, the rest from `debug` |
| `TZ` | Timezone for slots and displayed times: `Europe/Kyiv` |
| `PORT` | HTTP port of the health check and webhook, default 3000 |
| `WEBHOOK_URL` | Public base URL, e.g. `https://your-app.onrender.com`. Set: webhook. Unset: long polling |

Keep `WEBHOOK_URL` set in production: during a zero-downtime deploy two instances run for a moment, and
two long-polling instances get a 409 Conflict from Telegram. Leave it unset for local runs, and use a
separate bot token and database there.

## Deployment (Render)

- **Service type:** Web Service, because the webhook and the health check need HTTP
- **Build command:** `npm install && npm run build`
- **Start command:** `npm start`
- **Auto-deploy:** every push to `main` goes live
- **Health check:** `GET /health` returns 200 with `"status": "ok"`

Migration `003-same-slot-replies` runs at every startup. 001 and 002 are one-off and run by hand
(`src/database/migrations/run.ts`).

### Keeping the free tier awake

Render's free tier spins a service down after 15 minutes without inbound traffic, and a sleeping bot
publishes nothing.

- With `WEBHOOK_URL` set, the bot requests its own `${WEBHOOK_URL}/health` every 10 minutes. The request
  goes through Render's proxy, so it counts as inbound traffic. It only keeps a running instance awake.
- A cron-job.org job is the backup that wakes one that has already spun down: `GET
  https://your-app.onrender.com/health`, schedule `*/10 * * * *`. cron-job.org disables a job after
  repeated failures, so check now and then that it's still enabled.

## Logs

The bot logs through winston (`src/utils/logger.ts`) to stdout, which Render captures, and to
`logs/combined.log` and `logs/error.log`.

## Troubleshooting

Check first that the code you're debugging is the code that's deployed.

**The bot doesn't respond**
1. `curl https://your-app.onrender.com/health` should return 200.
2. Look for webhook errors in the Render logs, and check `WEBHOOK_URL`.
3. Check that `AUTHORIZED_USER_ID` is your id.

**Posts aren't published**
1. `/failed` lists the posts that failed on a network error or rate limit, and can requeue them.
2. The post's `error` field and the logs say why any other post failed.
3. The bot must be an admin of the channel, with permission to post.
4. A reply in `waiting_parent` goes out only after its parent.

**409 Conflict**: two instances are polling with one token. Set `WEBHOOK_URL` in production, and don't run a
local bot with the production token.

**Posts at the wrong time**: times are stored in UTC and slots are calculated in `TZ`. Check `TZ`, the
channel's `/interval` and the `/sleep` window.

**An album arrives as separate posts**: its messages came more than 1 s apart, the buffer window in
`src/bot/handlers/forward.handler.ts`.

### Database queries

```javascript
// Queued posts, next first
db.scheduledposts.find({ status: 'pending' }).sort({ scheduledTime: 1 })

// Last published
db.scheduledposts.find({ status: 'posted' }).sort({ postedAt: -1 }).limit(10)

// Failed
db.scheduledposts.find({ status: 'failed' })

// Publish a queued post now: the worker picks it up within 30 s
db.scheduledposts.updateOne({ _id: ObjectId('...') }, { $set: { scheduledTime: new Date() } })
```
