import { vi } from 'vitest';

import type { ExternalServices } from '../../src/runtime/external-services.js';
import { createSuccessfulVideoInspection } from './video-inspection.js';

export function createSuccessfulExternalServices(
  overrides: Partial<ExternalServices> = {},
): ExternalServices {
  return {
    inspectVideo: vi.fn(async () => createSuccessfulVideoInspection()),
    now: vi.fn(() => Date.now()),
    requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
    resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
    runDownload: vi.fn(async () => ({ exitCode: 0 })),
    runMerge: vi.fn(async () => ({ exitCode: 0 })),
    ...overrides,
  };
}
