import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createdTaskFromResponse, type CreatedTask } from './support/download-tasks.js';
import { createSuccessfulExternalServices } from './support/external-services.js';
import { createHttpHarness, type HttpHarness } from './support/http-harness.js';
import { expectNginxSecurityHeaders } from './support/nginx-security-headers.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const securityHeadersPath = join(repositoryRoot, 'infra/nginx/security-headers.conf');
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
      externalServices: createSuccessfulExternalServices({
        now: vi.fn(() => Date.now() + nowOffset),
      }),
      workerEnvironment: {
        FFMPEG_PATH: join(fixtureDirectory, 'fake-ffmpeg.mjs'),
        YT_DLP_PATH: join(fixtureDirectory, 'fake-yt-dlp.mjs'),
      },
    });
    harnesses.push(harness);
    // Linux mkdtemp creates 0700 directories, but production download volumes are
    // traversable by the unprivileged Nginx worker.
    await chmod(harness.downloadsDirectory, 0o755);
    const address = await harness.app.listen({ host: '0.0.0.0', port: 0 });
    const apiPort = new URL(address).port;
    const nginx = await startNginx(apiPort, harness.downloadsDirectory);

    const homepage = await fetch(`${nginx.origin}/`);
    expect(homepage.status).toBe(200);
    expectNginxSecurityHeaders(homepage.headers);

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
    const taskBody = (await createResponse.json()) as { taskId: string };
    const creationCookie = createResponse.headers.get('set-cookie')?.split(';', 1)[0];
    if (!creationCookie) throw new Error('Task creation did not set its authorization cookie');
    const task: CreatedTask = {
      cookie: creationCookie,
      taskId: taskBody.taskId,
      taskToken: creationCookie.slice(creationCookie.indexOf('=') + 1),
    };
    const taskCookie = await waitForCompletion(nginx.origin, task);

    const direct = await fetch(`${nginx.origin}/protected-downloads/${task.taskId}/video.mp4`);
    expect(direct.status).toBe(404);
    expectNginxSecurityHeaders(direct.headers);

    const unauthorized = await fetch(`${nginx.origin}/api/tasks/${task.taskId}/download`);
    expect(unauthorized.status).toBe(401);
    expectNginxSecurityHeaders(unauthorized.headers);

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
    expectNginxSecurityHeaders(ranged.headers);
    expect(await ranged.text()).toBe('fake');

    const wrongIpTaskResponse = await harness.app.inject({
      method: 'POST',
      payload: { previewToken: preview.previewToken },
      remoteAddress: '203.0.113.250',
      url: '/api/tasks',
    });
    expect(wrongIpTaskResponse.statusCode).toBe(201);
    const wrongIpTask = createdTaskFromResponse(wrongIpTaskResponse);
    await waitForInjectedCompletion(harness, wrongIpTask, '203.0.113.250');
    const wrongIp = await fetch(`${nginx.origin}/api/tasks/${wrongIpTask.taskId}/download`, {
      headers: { cookie: wrongIpTask.cookie! },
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
  containers.push(containerName);
  await execFileAsync('docker', [
    'run',
    '--detach',
    '--name',
    containerName,
    '--add-host',
    'host.docker.internal:host-gateway',
    '--publish',
    '127.0.0.1::80',
    '--volume',
    `${configPath}:/etc/nginx/conf.d/default.conf:ro`,
    '--volume',
    `${securityHeadersPath}:/etc/nginx/ifnet-security-headers.conf:ro`,
    '--volume',
    `${downloadsDirectory}:/data/downloads:ro`,
    'nginx:1.29-alpine',
  ]);
  const publishedPort = await waitForPublishedPort(containerName, '80/tcp');
  const origin = `http://127.0.0.1:${publishedPort}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${origin}/healthz`)).ok) return { containerName, origin };
    } catch {
      // Nginx is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const [{ stdout: state }, { stderr: logs }] = await Promise.all([
    execFileAsync('docker', ['inspect', '--format', '{{json .State}}', containerName]),
    execFileAsync('docker', ['logs', containerName]),
  ]);
  throw new Error(`Timed out waiting for Nginx\n${state.trim()}\n${logs.trim()}`);
}

async function waitForPublishedPort(containerName: string, containerPort: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const { stdout } = await execFileAsync('docker', ['port', containerName, containerPort]);
      const match = stdout.trim().match(/127\.0\.0\.1:(\d+)/);
      if (match?.[1]) return match[1];
    } catch {
      // Docker is still publishing the port.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const [{ stdout: state }, { stderr: logs }] = await Promise.all([
    execFileAsync('docker', ['inspect', '--format', '{{json .State}}', containerName]),
    execFileAsync('docker', ['logs', containerName]),
  ]);
  throw new Error(
    `Docker did not publish the Nginx test port ${containerPort}\n${state.trim()}\n${logs.trim()}`,
  );
}

async function waitForCompletion(origin: string, task: CreatedTask): Promise<string> {
  const cookie = await pollUntilCompleted(async () => {
    const response = await fetch(`${origin}/api/tasks/${task.taskId}`, {
      headers: { cookie: task.cookie! },
    });
    const body = (await response.json()) as { status?: string };
    if (response.ok && body.status === 'completed') {
      return {
        completed: true,
        value: response.headers.get('set-cookie')?.split(';', 1)[0] ?? task.cookie,
      };
    }
    return { completed: false };
  });
  if (!cookie) throw new Error('Completed task did not set its download cookie');
  return cookie;
}

async function waitForInjectedCompletion(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
): Promise<void> {
  await pollUntilCompleted(async () => {
    const response = await harness.app.inject({
      headers: { cookie: task.cookie },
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
