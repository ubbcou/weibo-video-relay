import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';

import { createIdentityAdministration } from '../src/identity/administration.js';
import { createIdentityModule } from '../src/identity/identity-module.js';
import { RedisIdentityRepository } from '../src/identity/redis-repository.js';

const execFileAsync = promisify(execFile);

describe('identity backup recovery', () => {
  it('restores members, credential states, and a valid session from an archived Redis AOF volume', async () => {
    const suffix = randomUUID();
    const sourceContainer = `ifnet-identity-backup-source-${suffix}`;
    const restoredContainer = `ifnet-identity-backup-restored-${suffix}`;
    const sourceVolume = `ifnet-identity-backup-source-${suffix}`;
    const archiveVolume = `ifnet-identity-backup-archive-${suffix}`;
    const restoredVolume = `ifnet-identity-backup-restored-${suffix}`;
    const containers = [sourceContainer, restoredContainer];
    const volumes = [sourceVolume, archiveVolume, restoredVolume];
    let sourceRedis: Redis | undefined;
    let restoredRedis: Redis | undefined;

    try {
      for (const volume of volumes) await execFileAsync('docker', ['volume', 'create', volume]);
      sourceRedis = await startPersistentRedis(sourceContainer, sourceVolume);

      const sourceRepository = new RedisIdentityRepository(sourceRedis);
      const administration = createIdentityAdministration(sourceRepository);
      const identity = createIdentityModule(sourceRepository);
      const now = Date.UTC(2026, 7, 5, 2);
      const activeMember = await administration.createMember({
        displayName: '备份恢复成员',
        now,
      });
      const activeCredential = await administration.issueCredential({
        label: '有效设备',
        memberId: activeMember.id,
        now,
      });
      const revokedCredential = await administration.issueCredential({
        label: '已撤销设备',
        memberId: activeMember.id,
        now,
      });
      const suspendedMember = await administration.createMember({
        displayName: '备份时已停用成员',
        now,
      });
      const suspendedCredential = await administration.issueCredential({
        label: '停用前设备',
        memberId: suspendedMember.id,
        now,
      });
      const activeSession = await identity.createSession({
        accessKey: activeCredential.accessKey,
        clientIp: '203.0.113.40',
        now,
      });
      await administration.revokeCredential(revokedCredential.credential.id, now + 1);
      await administration.setMemberStatus(suspendedMember.id, 'suspended', now + 2);
      await sourceRedis.save();
      await sourceRedis.quit();
      sourceRedis = undefined;
      await execFileAsync('docker', ['stop', sourceContainer]);

      await execFileAsync('docker', [
        'run',
        '--rm',
        '--volume',
        `${sourceVolume}:/source:ro`,
        '--volume',
        `${archiveVolume}:/backup`,
        'alpine:3.22',
        'tar',
        '-C',
        '/source',
        '-czf',
        '/backup/redis-data.tar.gz',
        '.',
      ]);
      await execFileAsync('docker', [
        'run',
        '--rm',
        '--volume',
        `${archiveVolume}:/backup:ro`,
        'alpine:3.22',
        'test',
        '-s',
        '/backup/redis-data.tar.gz',
      ]);
      await execFileAsync('docker', [
        'run',
        '--rm',
        '--volume',
        `${restoredVolume}:/target`,
        '--volume',
        `${archiveVolume}:/backup:ro`,
        'alpine:3.22',
        'tar',
        '-C',
        '/target',
        '-xzf',
        '/backup/redis-data.tar.gz',
      ]);

      restoredRedis = await startPersistentRedis(restoredContainer, restoredVolume);
      const restoredRepository = new RedisIdentityRepository(restoredRedis);
      const restoredAdministration = createIdentityAdministration(restoredRepository);
      const restoredIdentity = createIdentityModule(restoredRepository);

      await expect(restoredAdministration.listMembers()).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: activeMember.id, status: 'active' }),
          expect.objectContaining({ id: suspendedMember.id, status: 'suspended' }),
        ]),
      );
      await expect(restoredAdministration.listCredentials(activeMember.id)).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: activeCredential.credential.id, status: 'active' }),
          expect.objectContaining({ id: revokedCredential.credential.id, status: 'revoked' }),
        ]),
      );
      await expect(
        restoredIdentity.resolveRequest({
          clientIp: '198.51.100.40',
          cookieHeader: activeSession.setCookie,
          now: now + 3,
        }),
      ).resolves.toMatchObject({ kind: 'member', memberId: activeMember.id });
      await expect(
        restoredIdentity.createSession({
          accessKey: revokedCredential.accessKey,
          clientIp: '203.0.113.41',
          now: now + 3,
        }),
      ).rejects.toThrow('invalid credential');
      await expect(
        restoredIdentity.createSession({
          accessKey: suspendedCredential.accessKey,
          clientIp: '203.0.113.42',
          now: now + 3,
        }),
      ).rejects.toThrow('invalid credential');
      await expect(countKeys(restoredRedis, 'identity:v1:member:*')).resolves.toBe(2);
      await expect(countKeys(restoredRedis, 'identity:v1:credential:*')).resolves.toBe(3);
      await expect(countKeys(restoredRedis, 'identity:v1:session:*')).resolves.toBe(1);
      await expect(restoredRedis.config('GET', 'appendonly')).resolves.toEqual([
        'appendonly',
        'yes',
      ]);
    } finally {
      await sourceRedis?.quit().catch(() => sourceRedis?.disconnect());
      await restoredRedis?.quit().catch(() => restoredRedis?.disconnect());
      for (const container of containers) {
        await execFileAsync('docker', ['rm', '--force', container]).catch(() => undefined);
      }
      for (const volume of volumes) {
        await execFileAsync('docker', ['volume', 'rm', '--force', volume]).catch(() => undefined);
      }
    }
  });
});

async function startPersistentRedis(containerName: string, volumeName: string): Promise<Redis> {
  await execFileAsync('docker', [
    'run',
    '--detach',
    '--name',
    containerName,
    '--publish',
    '127.0.0.1::6379',
    '--volume',
    `${volumeName}:/data`,
    'redis:7.4-alpine',
    'redis-server',
    '--appendonly',
    'yes',
    '--appendfsync',
    'always',
    '--aof-use-rdb-preamble',
    'yes',
  ]);

  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const { stdout } = await execFileAsync('docker', ['port', containerName, '6379/tcp']);
      const port = stdout.trim().match(/127\.0\.0\.1:(\d+)/)?.[1];
      if (port) {
        const redis = new Redis(`redis://127.0.0.1:${port}`, { maxRetriesPerRequest: 1 });
        redis.on('error', () => undefined);
        if ((await redis.ping()) === 'PONG') return redis;
        await redis.quit().catch(() => redis.disconnect());
      }
    } catch {
      await delay(25);
    }
  }
  throw new Error('Timed out waiting for persistent Redis');
}

async function countKeys(redis: Redis, pattern: string): Promise<number> {
  let cursor = '0';
  let count = 0;
  do {
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    cursor = nextCursor;
    count += keys.length;
  } while (cursor !== '0');
  return count;
}
