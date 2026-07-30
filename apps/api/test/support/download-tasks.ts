import type { HttpHarness } from './http-harness.js';

export interface CreatedTask {
  cookie?: string;
  taskId: string;
  taskToken: string;
}

export function createdTaskFromResponse(response: {
  headers: Record<string, number | string | string[] | undefined>;
  json: () => unknown;
}): CreatedTask {
  const body = response.json() as { taskId?: unknown };
  if (typeof body.taskId !== 'string') {
    throw new Error('Task creation response did not include a task ID');
  }
  const taskId = body.taskId;
  const setCookie = response.headers['set-cookie'];
  const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';', 1)[0]!;
  const separator = cookie.indexOf('=');
  if (separator < 1) throw new Error('Task creation response did not set a token cookie');
  return { cookie, taskId, taskToken: cookie.slice(separator + 1) };
}

export function getTask(harness: HttpHarness, task: CreatedTask, remoteAddress: string) {
  return harness.app.inject({
    headers: task.cookie ? { cookie: task.cookie } : { authorization: `Bearer ${task.taskToken}` },
    method: 'GET',
    remoteAddress,
    url: `/api/tasks/${task.taskId}`,
  });
}

export async function waitForStatus(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
  status: string,
) {
  return waitForTask(
    harness,
    task,
    remoteAddress,
    `to reach ${status}`,
    (response) => response.statusCode === 200 && response.json().status === status,
  );
}

export async function waitForTask(
  harness: HttpHarness,
  task: CreatedTask,
  remoteAddress: string,
  expectation: string,
  matches: (response: Awaited<ReturnType<typeof getTask>>) => boolean,
) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await getTask(harness, task, remoteAddress);
    if (matches(response)) return response;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for task ${task.taskId} ${expectation}`);
}
