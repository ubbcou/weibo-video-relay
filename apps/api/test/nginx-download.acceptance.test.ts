import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHttpHarness, type HttpHarness } from './support/http-harness.js';
import { createSuccessfulVideoInspection } from './support/video-inspection.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const harnesses: HttpHarness[] = [];
const containers: string[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(containers.splice(0).map((name) => stopContainer(name)));
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe('Nginx protected file delivery', () => {
  it('rejects the internal path and serves authorized MP4 byte ranges', async () => {
    const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
    let nowOffset = 0;
    const harness = await createHttpHarness({
      externalServices: {
        inspectVideo: vi.fn(async () => createSuccessfulVideoInspection()),
        now: vi.fn(() => Date.now() + nowOffset),
        requestPinnedHttp: vi.fn(async () => ({ statusCode: 200 })),
        resolveDns: vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }]),
        runDownload: vi.fn(async () => ({ exitCode: 0 })),
        runMerge: vi.fn(async () => ({ exitCode: 0 })),
      },
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    const address = await harness.app.listen({ host: '0.0.0.0', port: 0 });
    const apiPort = new URL(address).port;
    const nginx = await startNginx(apiPort, harness.downloadsDirectory);
    containers.push(nginx.containerName);

    const previewResponse = await fetch(`${nginx.origin}/api/previews`, {
      body: JSON.stringify({ url: 'https://weibo.com/tv/show/1034:5054085358092320' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
    });
    expect(previewResponse.status).toBe(200);
    const preview = (await previewResponse.json()) as { previewToken: string };
    const createResponse = await fetch(`${nginx.origin}/api/tasks`, {
      body: JSON.stringify({ previewToken: preview.previewToken }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
    });
    expect(createResponse.status).toBe(201);
    const task = (await createResponse.json()) as { taskId: string; taskToken: string };
    const taskCookie = await waitForCompletion(nginx.origin, task);

    const direct = await fetch(`${nginx.origin}/protected-downloads/${task.taskId}/video.mp4`);
    expect(direct.status).toBe(404);

    const unauthorized = await fetch(`${nginx.origin}/api/tasks/${task.taskId}/download`);
    expect(unauthorized.status).toBe(401);

    const ranged = await fetch(`${nginx.origin}/api/tasks/${task.taskId}/download`, {
      headers: {
        cookie: taskCookie,
        range: 'bytes=0-3',
      },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('accept-ranges')).toBe('bytes');
    expect(ranged.headers.get('content-range')).toBe('bytes 0-3/19');
    expect(ranged.headers.get('content-type')).toBe('video/mp4');
    expect(ranged.headers.get('content-disposition')).toContain(
      "filename*=UTF-8''%E6%B5%8B%E8%AF%95%E8%A7%86%E9%A2%91.mp4",
    );
    expect(await ranged.text()).toBe('fake');

    const wrongIpTaskResponse = await harness.app.inject({
      method: 'POST',
      payload: { previewToken: preview.previewToken },
      remoteAddress: '203.0.113.250',
      url: '/api/tasks',
    });
    expect(wrongIpTaskResponse.statusCode).toBe(201);
    const wrongIpTask = wrongIpTaskResponse.json() as { taskId: string; taskToken: string };
    await waitForInjectedCompletion(harness, wrongIpTask, '203.0.113.250');
    const wrongIp = await fetch(`${nginx.origin}/api/tasks/${wrongIpTask.taskId}/download`, {
      headers: { authorization: `Bearer ${wrongIpTask.taskToken}` },
    });
    expect(wrongIp.status).toBe(401);

    nowOffset = 30 * 60 * 1_000 + 1;
    const expired = await fetch(`${nginx.origin}/api/tasks/${task.taskId}/download`, {
      headers: { cookie: taskCookie },
    });
    expect(expired.status).toBe(401);
  }, 45_000);
});

async function startNginx(
  apiPort: string,
  downloadsDirectory: string,
): Promise<{ containerName: string; origin: string }> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'ifnet-nginx-'));
  temporaryDirectories.push(temporaryDirectory);
  const sourceConfig = await readFile(join(repositoryRoot, 'infra/nginx/default.conf'), 'utf8');
  const configPath = join(temporaryDirectory, 'default.conf');
  await writeFile(
    configPath,
    sourceConfig.replace('http://api:3000', `http://host.docker.internal:${apiPort}`),
  );
  const containerName = `ifnet-nginx-${randomUUID()}`;
  await execFileAsync('docker', [
    'run',
    '--detach',
    '--rm',
    '--name',
    containerName,
    '--add-host',
    'host.docker.internal:host-gateway',
    '--publish',
    '127.0.0.1::80',
    '--volume',
    `${configPath}:/etc/nginx/conf.d/default.conf:ro`,
    '--volume',
    `${downloadsDirectory}:/data/downloads:ro`,
    'nginx:1.29-alpine',
  ]);
  const { stdout } = await execFileAsync('docker', ['port', containerName, '80/tcp']);
  const match = stdout.trim().match(/127\.0\.0\.1:(\d+)/);
  if (!match?.[1]) throw new Error('Docker did not publish the Nginx test port');
  const origin = `http://127.0.0.1:${match[1]}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${origin}/healthz`)).ok) return { containerName, origin };
    } catch {
      // Nginx is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for Nginx');
}

async function waitForCompletion(
  origin: string,
  task: { taskId: string; taskToken: string },
): Promise<string> {
  const cookie = await pollUntilCompleted(async () => {
    const response = await fetch(`${origin}/api/tasks/${task.taskId}`, {
      headers: { authorization: `Bearer ${task.taskToken}` },
    });
    const body = (await response.json()) as { status?: string };
    if (response.ok && body.status === 'completed') {
      return { completed: true, value: response.headers.get('set-cookie')?.split(';', 1)[0] };
    }
    return { completed: false };
  });
  if (!cookie) throw new Error('Completed task did not set its download cookie');
  return cookie;
}

async function waitForInjectedCompletion(
  harness: HttpHarness,
  task: { taskId: string; taskToken: string },
  remoteAddress: string,
): Promise<void> {
  await pollUntilCompleted(async () => {
    const response = await harness.app.inject({
      headers: { authorization: `Bearer ${task.taskToken}` },
      method: 'GET',
      remoteAddress,
      url: `/api/tasks/${task.taskId}`,
    });
    return {
      completed: response.statusCode === 200 && response.json().status === 'completed',
    };
  });
}

async function pollUntilCompleted<T>(
  check: () => Promise<{ completed: boolean; value?: T }>,
): Promise<T | undefined> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await check();
    if (result.completed) return result.value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for task completion');
}

async function stopContainer(name: string): Promise<void> {
  try {
    await execFileAsync('docker', ['rm', '--force', name]);
  } catch {
    // The container may already have stopped and removed itself.
  }
}
