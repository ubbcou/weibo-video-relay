import process from 'node:process';

import { Redis } from 'ioredis';

import { createStructuredLogger } from '@ifnet/observability';

import { createIdentityAdministration } from './identity/administration.js';
import { runIdentityCli } from './identity/cli.js';
import { RedisIdentityRepository } from './identity/redis-repository.js';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
  connectTimeout: 2_000,
  maxRetriesPerRequest: 1,
});
const administration = createIdentityAdministration(new RedisIdentityRepository(redis), {
  observability: createStructuredLogger({ service: 'api' }),
});

try {
  process.exitCode = await runIdentityCli(process.argv.slice(2), {
    administration,
    now: Date.now,
    stderr: (value) => process.stderr.write(value),
    stdout: (value) => process.stdout.write(value),
  });
} finally {
  await redis.quit();
}
