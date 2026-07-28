import { describe, expect, it } from 'vitest';

import { DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES } from '@ifnet/download-accounting';
import { pressureLevel } from '@ifnet/download-accounting/storage-pressure';

describe('storage pressure thresholds', () => {
  it('uses separate reject and worker-pause thresholds', () => {
    expect(pressureLevel(79.99, 0)).toBe('normal');
    expect(pressureLevel(80, 0)).toBe('rejecting');
    expect(pressureLevel(89.99, 0)).toBe('rejecting');
    expect(pressureLevel(90, 0)).toBe('paused');
  });

  it('pauses when the download directory reaches its soft limit', () => {
    expect(pressureLevel(10, DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES - 1)).toBe('normal');
    expect(pressureLevel(10, DOWNLOAD_DIRECTORY_SOFT_LIMIT_BYTES)).toBe('paused');
  });
});
