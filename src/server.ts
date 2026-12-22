import 'dotenv/config';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const { app } = await buildApp(config);

  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    {
      port: config.port,
      docs: '/docs',
      evalHooks: config.enableEvalHooks,
      database: config.databasePath,
    },
    'tomato-live is accepting requests',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    try {
      await app.close();
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, 'error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error('Failed to start tomato-live:', error);
  process.exit(1);
});
