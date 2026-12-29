import dotenv from 'dotenv';

import { createApp } from './app.js';
import { createDatabasePool, initializeDatabase } from './database.js';
import { WalletService } from './service.js';

const bootstrap = async (): Promise<void> => {
  dotenv.config();

  const paystackSecretKey = process.env.PAYSTACK_SECRET_KEY?.trim();
  if (!paystackSecretKey) {
    throw new Error('PAYSTACK_SECRET_KEY is required to start the wallet API.');
  }

  const pool = createDatabasePool();
  await initializeDatabase(pool);

  const walletService = new WalletService(pool, paystackSecretKey);
  await walletService.seedSettlementAccount();

  const app = createApp(walletService);
  const port = Number(process.env.PORT ?? 3000);

  app.listen(port, () => {
    process.stdout.write(`PayJar API listening on port ${port}\n`);
  });
};

bootstrap().catch((error: Error) => {
  process.stderr.write(`Failed to start PayJar: ${error.message}\n`);
  process.exit(1);
});