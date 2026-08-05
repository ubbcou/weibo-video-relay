import process from 'node:process';

import { Redis } from 'ioredis';

import { createStructuredLogger } from '@ifnet/observability';

import { createIdentityAdministration } from './identity/administration.js';
import { IDENTITY_CLI_USAGE, runIdentityCli } from './identity/cli.js';
import { RedisIdentityRepository } from './identity/redis-repository.js';

const arguments_ = process.argv.slice(2);

if (arguments_.length === 1 && arguments_[0] === '--help') {
  process.stdout.write(`${IDENTITY_CLI_USAGE}\n`);
} else {
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
    connectTimeout: 2_000,
    maxRetriesPerRequest: 1,
  });
  const administration = createIdentityAdministration(new RedisIdentityRepository(redis), {
    observability: createStructuredLogger({ service: 'api' }),
  });

  try {
    process.exitCode = await runIdentityCli(arguments_, {
      administration,
      now: Date.now,
      stderr: (value) => process.stderr.write(value),
      stdout: (value) => process.stdout.write(value),
    });
  } finally {
    await redis.quit();
  }
}
