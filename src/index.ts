import http from 'http';
import { logger } from './utils/logger.js';
import { config } from './config/index.js';
import { connectDatabase, disconnectDatabase } from './database/connection.js';
import { migrateSameSlotReplies } from './database/migrations/003-same-slot-replies.js';
import { initBot, bot } from './bot/bot.js';
import { createWebhookHandler, webhookSecret } from './bot/webhook.js';
import { PostWorkerService, SHUTDOWN_TIMEOUT_MS } from './services/post-worker.service.js';
import { DIContainer } from './shared/di/container.js';

// Import handlers to register them
import './bot/handlers/command.handler.js';
import './bot/handlers/forward.handler.js';
import './bot/handlers/callbacks/index.js';

let server: http.Server | null = null;
let postWorker: PostWorkerService | null = null;

async function main() {
  try {
    logger.info('Starting Telegram Channel Poster Bot...');
    logger.info(`Environment: ${config.nodeEnv}`);
    logger.info(`Timezone: ${config.timezone}`);

    // Connect to MongoDB
    await connectDatabase();
    // Before the worker starts: it publishes same-slot replies only as posts of their own.
    await migrateSameSlotReplies();

    // Initialize the bot
    await initBot();

    // Set command hints for better UX
    await bot.api.setMyCommands([
      { command: 'start', description: 'Show welcome message' },
      { command: 'help', description: 'Show help and available commands' },
      { command: 'setnickname', description: 'Set your nickname (required to propose posts)' },
      { command: 'addchannel', description: 'Add a new posting channel' },
      { command: 'removechannel', description: 'Remove a posting channel' },
      { command: 'listchannels', description: 'List all configured channels' },
      { command: 'status', description: 'View scheduled posts' },
      { command: 'queue', description: 'View and manage the post queue' },
      { command: 'failed', description: 'Reschedule or delete posts that failed to publish' },
      { command: 'sleep', description: 'Configure sleep hours (no posts during window)' },
      { command: 'interval', description: 'Set post interval (15 / 30 / 60 min)' },
      { command: 'addgreen', description: 'Add channel to green list (reply to message)' },
      { command: 'addred', description: 'Add channel to red list (reply to message)' },
      { command: 'remove', description: 'Remove channel from lists (reply to message)' },
      { command: 'addnickname', description: 'Set nickname for a user' },
      { command: 'removenickname', description: 'Remove nickname for a user' },
      { command: 'listnicknames', description: 'List all configured nicknames' },
      { command: 'getid', description: 'Get user/channel ID (reply or @username)' },
      { command: 'addpreset', description: 'Add a custom text preset' },
      { command: 'removepreset', description: 'Remove a custom text preset' },
      { command: 'listpresets', description: 'List all custom text presets' },
    ]);
    logger.info('Command hints configured');

    // Initialize DI container with all services
    DIContainer.initialize(bot.api);
    logger.info('DI Container initialized with all services');

    // Set webhook if WEBHOOK_URL is provided, otherwise use long polling
    const webhookUrl = process.env.WEBHOOK_URL;
    const webhookPath = '/webhook';

    if (webhookUrl) {
      logger.info(`Setting up webhook at ${webhookUrl}${webhookPath}`);
      await bot.api.setWebhook(`${webhookUrl}${webhookPath}`, {
        secret_token: webhookSecret(config.botToken),
        // Empty means Telegram's defaults, widget_query included; omitted would keep whatever was set before.
        allowed_updates: [],
      });
    } else {
      logger.warn('No WEBHOOK_URL provided, using long polling (not recommended for production)');
    }

    // Start post worker for scheduled publishing
    postWorker = new PostWorkerService(bot.api);
    postWorker.start();

    // Start HTTP server for health checks and webhooks
    const port = process.env.PORT ?? 3000;
    const healthResponse = JSON.stringify({ status: 'ok', service: 'telegram-poster-bot' });
    const notFoundResponse = JSON.stringify({ error: 'Not found' });

    // Create webhook handler
    const handleWebhook = createWebhookHandler(bot);

    server = http.createServer(async (req, res) => {
      // Handle webhook
      if (req.url === webhookPath && req.method === 'POST') {
        try {
          await handleWebhook(req, res);
        } catch (error) {
          logger.error('Error handling webhook:', error);
          res.writeHead(500);
          res.end();
        }
        return;
      }

      // Health check endpoint
      const isHealthEndpoint = req.url === '/health' || req.url === '/';
      res.writeHead(isHealthEndpoint ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(isHealthEndpoint ? healthResponse : notFoundResponse);
    });

    server.listen(port, async () => {
      logger.info(`Server listening on port ${port}`);

      // Render's free tier sleeps after 15 min without inbound traffic; a request to our own
      // public URL goes through Render's proxy and counts. Survives the external pinger dying.
      // ponytail: keeps a running instance awake only; once spun down, cron-job.org or a webhook wakes it.
      if (webhookUrl) {
        setInterval(() => {
          fetch(`${webhookUrl}/health`, { signal: AbortSignal.timeout(10_000) })
            .then(async (res) => {
              await res.body?.cancel();
              if (!res.ok) logger.warn(`Keep-alive ping returned ${res.status}`);
            })
            .catch((error: Error) => logger.warn(`Keep-alive ping failed: ${error.message} (${String(error.cause)})`));
        }, 10 * 60 * 1000).unref();
      } else {
        // No webhook: long polling
        logger.info('Starting long polling...');
        bot.start().catch((error) => {
          logger.error('Error in long polling:', error);
        });
      }
    });

    logger.info('Bot is running...');
  } catch (error) {
    logger.error('Failed to start bot:', error);
    process.exit(1);
  }
}

let isShuttingDown = false;

// Graceful shutdown
async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info('Shutting down gracefully...');

  try {
    // Stop new work and wait for any in-flight publish cycle and HTTP requests before closing MongoDB.
    // Render gives 30s after SIGTERM by default; PostWorkerService bounds its wait to 25s.
    const workerStop = postWorker ? postWorker.stop() : Promise.resolve(true);

    // Stop bot if running in long polling mode
    const botStop = !process.env.WEBHOOK_URL
      ? bot.stop().then(() => {
          logger.info('Bot stopped');
        })
      : Promise.resolve();

    // Close HTTP server (drop idle keep-alive sockets so shutdown doesn't stall)
    const serverStop = server
      ? new Promise<void>((resolve) => {
          server?.close(() => {
            logger.info('HTTP server closed');
            resolve();
          });
          server?.closeIdleConnections();
        })
      : Promise.resolve();

    // Bound the entire drain phase to SHUTDOWN_TIMEOUT_MS (25s) inside Render's 30s SIGTERM
    // window so a hung HTTP request or polling handler can't prevent disconnectDatabase().
    let shutdownTimer: NodeJS.Timeout | undefined;
    try {
      const drained = await Promise.race([
        Promise.all([workerStop, botStop, serverStop]).then(() => true),
        new Promise<boolean>((resolve) => {
          shutdownTimer = setTimeout(() => resolve(false), SHUTDOWN_TIMEOUT_MS);
        }),
      ]);
      if (!drained) {
        logger.warn(`Shutdown drain exceeded ${SHUTDOWN_TIMEOUT_MS}ms; closing remaining connections`);
        server?.closeAllConnections();
      }
    } finally {
      if (shutdownTimer) clearTimeout(shutdownTimer);
    }

    await disconnectDatabase();
    logger.info('Shutdown complete');
    process.exit(0);
  } catch (error) {
    logger.error('Error during shutdown:', error);
    process.exit(1);
  }
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Handle unhandled rejections
process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

// Start the application
main();
