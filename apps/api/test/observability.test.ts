import { describe, expect, it } from 'vitest';

import { createStructuredLogger, fingerprintIp } from '@ifnet/observability';

describe('structured observability logs', () => {
  it('keeps useful event fields while removing credentials, IPs, queries, paths, and output', () => {
    const lines: string[] = [];
    const logger = createStructuredLogger({
      now: () => Date.UTC(2026, 6, 28, 12),
      service: 'api',
      write: (line) => lines.push(line),
    });
    const clientIpHash = fingerprintIp('203.0.113.42', 'test-log-secret');

    logger.warn('task.retry', {
      authorization: 'Bearer task-token-value',
      clientIp: '203.0.113.42',
      clientIpHash,
      detail: 'failed at /data/downloads/private-task/video.mp4 for 203.0.113.42',
      sourceUrl: 'https://weibo.com/tv/show?id=sensitive&token=secret',
      stderr: 'unbounded upstream output',
      taskId: 'safe-task-id',
      taskToken: 'task-token-value',
    });

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      clientIp: '[redacted]',
      clientIpHash,
      event: 'task.retry',
      level: 'warn',
      service: 'api',
      sourceUrl: 'https://weibo.com/tv/show',
      taskId: 'safe-task-id',
      taskToken: '[redacted]',
    });
    expect(lines[0]).not.toContain('203.0.113.42');
    expect(lines[0]).not.toContain('sensitive');
    expect(lines[0]).not.toContain('task-token-value');
    expect(lines[0]).not.toContain('/data/downloads');
    expect(lines[0]).not.toContain('unbounded upstream output');
  });
});
