import process from 'node:process';

const origin = process.env.API_HEALTH_ORIGIN ?? 'http://127.0.0.1:3000';
const terminateUnresponsive = process.argv.includes('--terminate-unresponsive');

const [live, ready] = await Promise.all([check('/api/health/live'), check('/api/health/ready')]);

if (!live && terminateUnresponsive) terminateContainer();
process.exitCode = live && ready ? 0 : 1;

async function check(path: string): Promise<boolean> {
  try {
    const response = await fetch(`${origin}${path}`, {
      signal: AbortSignal.timeout(1_500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function terminateContainer(): void {
  try {
    process.kill(1, 'SIGTERM');
  } catch {
    // Docker still records the failed health check if PID 1 is already gone.
  }
}
