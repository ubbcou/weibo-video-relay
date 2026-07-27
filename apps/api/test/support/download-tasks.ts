import type { HttpHarness } from './http-harness.js';

export interface CreatedTask {
  taskId: string;
  taskToken: string;
}

export function getTask(harness: HttpHarness, task: CreatedTask, remoteAddress: string) {
  return harness.app.inject({
    headers: { authorization: `Bearer ${task.taskToken}` },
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
