import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { BotService } from './bot/bot.service';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    bufferLogs: true,
  });

  const bot = app.get(BotService);
  await bot.start();

  const logger = new Logger('Bootstrap');
  logger.log('Finance Telegram bot is running');

  const shutdown = async (signal: string) => {
    logger.warn(`Received ${signal}, shutting down...`);
    await app.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((error) => {
  const logger = new Logger('Bootstrap');
  logger.error('Failed to start application', error as Error);
  process.exit(1);
});
