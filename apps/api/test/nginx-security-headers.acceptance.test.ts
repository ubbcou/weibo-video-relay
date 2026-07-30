import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { expectNginxSecurityHeaders } from './support/nginx-security-headers.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const securityHeadersPath = join(repositoryRoot, 'infra/nginx/security-headers.conf');
const containers: string[] = [];
const networks: string[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(containers.splice(0).map((name) => stopContainer(name)));
  await Promise.all(networks.splice(0).map((name) => removeNetwork(name)));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe('production Nginx security headers', () => {
  it('protects standalone TLS page, health, error, and internal download responses', async () => {
    const origin = await startStandaloneTlsNginx();

    for (const path of ['/', '/healthz', '/missing', '/protected-downloads/video.mp4']) {
      const response = await getHttpsResponse(origin.tlsPort, path);
      expectNginxSecurityHeaders(response.headers);
      expect(response.headers['strict-transport-security']).toBe('max-age=31536000');
    }

    for (const path of ['/', '/healthz', '/.well-known/acme-challenge/missing']) {
      const response = await getHttpResponse(origin.httpPort, path);
      expectNginxSecurityHeaders(response.headers);
      expect(response.headers['strict-transport-security']).toBeUndefined();
    }
  });

  it('protects both layers of the host TLS to host-proxy chain without duplicate headers', async () => {
    const origins = await startHostProxyChain();

    for (const path of ['/', '/healthz', '/api/unavailable', '/protected-downloads/video.mp4']) {
      const innerResponse = await getHttpResponse(origins.innerPort, path);
      expectNginxSecurityHeaders(innerResponse.headers);
      expect(innerResponse.headers['strict-transport-security']).toBeUndefined();

      const outerResponse = await getHttpsResponse(origins.outerPort, path);
      expectNginxSecurityHeaders(outerResponse.headers);
      expect(outerResponse.headers['strict-transport-security']).toBe('max-age=31536000');
    }

    for (const path of ['/', '/.well-known/acme-challenge/missing']) {
      const response = await getHttpResponse(origins.outerHttpPort, path);
      expectNginxSecurityHeaders(response.headers);
      expect(response.headers['strict-transport-security']).toBeUndefined();
    }
  });

  it('does not write thumbnail tokens to either production Nginx access log', async () => {
    const token = 'sensitive-thumbnail-token';
    const path = '/api/thumbnails/public-route-id';
    const headers = { cookie: `__Secure-thumbnail_token_public-route-id=${token}` };
    const standalone = await startStandaloneTlsNginx();
    await getHttpResponse(standalone.httpPort, path, headers);
    await getHttpsResponse(standalone.tlsPort, path, headers);

    const hostChain = await startHostProxyChain();
    await getHttpResponse(hostChain.outerHttpPort, path, headers);
    await getHttpsResponse(hostChain.outerPort, path, headers);

    for (const containerName of [
      standalone.containerName,
      hostChain.innerContainerName,
      hostChain.outerContainerName,
    ]) {
      const { stderr, stdout } = await execFileAsync('docker', ['logs', containerName]);
      expect(`${stdout}\n${stderr}`).not.toContain(token);
    }
  });
});

async function startStandaloneTlsNginx(): Promise<{
  containerName: string;
  httpPort: string;
  tlsPort: string;
}> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'ifnet-nginx-security-'));
  temporaryDirectories.push(temporaryDirectory);
  const certificatePath = join(temporaryDirectory, 'fullchain.pem');
  const privateKeyPath = join(temporaryDirectory, 'privkey.pem');
  await createCertificate(certificatePath, privateKeyPath);

  const sourceConfig = await readFile(
    join(repositoryRoot, 'infra/nginx/production.conf.template'),
    'utf8',
  );
  const configPath = join(temporaryDirectory, 'default.conf');
  await writeFile(
    configPath,
    sourceConfig
      .replaceAll('${APP_DOMAIN}', 'test.local')
      .replaceAll('${TLS_CERTIFICATE}', '/etc/nginx/testcert/fullchain.pem')
      .replaceAll('${TLS_PRIVATE_KEY}', '/etc/nginx/testcert/privkey.pem')
      .replace('http://api:3000', 'http://127.0.0.1:65535'),
  );

  const containerName = `ifnet-nginx-security-${randomUUID()}`;
  containers.push(containerName);
  await execFileAsync('docker', [
    'run',
    '--detach',
    '--name',
    containerName,
    '--publish',
    '127.0.0.1::80',
    '--publish',
    '127.0.0.1::443',
    '--volume',
    `${configPath}:/etc/nginx/conf.d/default.conf:ro`,
    '--volume',
    `${securityHeadersPath}:/etc/nginx/ifnet-security-headers.conf:ro`,
    '--volume',
    `${temporaryDirectory}:/etc/nginx/testcert:ro`,
    'nginx:1.29-alpine',
  ]);
  const [httpPort, tlsPort] = await Promise.all([
    waitForPublishedPort(containerName, '80/tcp'),
    waitForPublishedPort(containerName, '443/tcp'),
  ]);
  await Promise.all([waitForHttp(httpPort), waitForHttps(tlsPort, containerName)]);
  return { containerName, httpPort, tlsPort };
}

async function startHostProxyChain(): Promise<{
  innerContainerName: string;
  innerPort: string;
  outerContainerName: string;
  outerHttpPort: string;
  outerPort: string;
}> {
  const networkName = `ifnet-nginx-security-${randomUUID()}`;
  await execFileAsync('docker', ['network', 'create', networkName]);
  networks.push(networkName);

  const innerDirectory = await mkdtemp(join(tmpdir(), 'ifnet-nginx-host-proxy-'));
  temporaryDirectories.push(innerDirectory);
  const innerSource = await readFile(
    join(repositoryRoot, 'infra/nginx/host-proxy.conf.template'),
    'utf8',
  );
  const innerConfigPath = join(innerDirectory, 'default.conf');
  await writeFile(
    innerConfigPath,
    innerSource
      .replaceAll('${APP_DOMAIN}', 'test.local')
      .replace('http://api:3000', 'http://127.0.0.1:65535'),
  );

  const innerContainerName = `ifnet-nginx-host-proxy-${randomUUID()}`;
  containers.push(innerContainerName);
  await execFileAsync('docker', [
    'run',
    '--detach',
    '--name',
    innerContainerName,
    '--network',
    networkName,
    '--network-alias',
    'host-proxy',
    '--publish',
    '127.0.0.1::80',
    '--volume',
    `${innerConfigPath}:/etc/nginx/conf.d/default.conf:ro`,
    '--volume',
    `${securityHeadersPath}:/etc/nginx/ifnet-security-headers.conf:ro`,
    'nginx:1.29-alpine',
  ]);
  const innerPort = await waitForPublishedPort(innerContainerName, '80/tcp');
  await waitForHttp(innerPort);

  const outerDirectory = await mkdtemp(join(tmpdir(), 'ifnet-nginx-host-'));
  temporaryDirectories.push(outerDirectory);
  const certificatePath = join(outerDirectory, 'fullchain.pem');
  const privateKeyPath = join(outerDirectory, 'privkey.pem');
  await createCertificate(certificatePath, privateKeyPath);
  const outerSource = await readFile(
    join(repositoryRoot, 'infra/host-nginx/wb.ifnet.top.conf'),
    'utf8',
  );
  const outerConfigPath = join(outerDirectory, 'default.conf');
  await writeFile(
    outerConfigPath,
    outerSource
      .replaceAll('wb.ifnet.top', 'test.local')
      .replace(
        '/etc/letsencrypt/live/test.local/fullchain.pem',
        '/etc/nginx/testcert/fullchain.pem',
      )
      .replace('/etc/letsencrypt/live/test.local/privkey.pem', '/etc/nginx/testcert/privkey.pem')
      .replace('http://127.0.0.1:18080', 'http://host-proxy:80'),
  );

  const outerContainerName = `ifnet-nginx-host-${randomUUID()}`;
  containers.push(outerContainerName);
  await execFileAsync('docker', [
    'run',
    '--detach',
    '--name',
    outerContainerName,
    '--network',
    networkName,
    '--publish',
    '127.0.0.1::80',
    '--publish',
    '127.0.0.1::443',
    '--volume',
    `${outerConfigPath}:/etc/nginx/conf.d/default.conf:ro`,
    '--volume',
    `${securityHeadersPath}:/etc/nginx/ifnet-security-headers.conf:ro`,
    '--volume',
    `${outerDirectory}:/etc/nginx/testcert:ro`,
    'nginx:1.29-alpine',
  ]);
  const [outerHttpPort, outerPort] = await Promise.all([
    waitForPublishedPort(outerContainerName, '80/tcp'),
    waitForPublishedPort(outerContainerName, '443/tcp'),
  ]);
  await waitForHttps(outerPort, outerContainerName);
  return {
    innerContainerName,
    innerPort,
    outerContainerName,
    outerHttpPort,
    outerPort,
  };
}

async function createCertificate(certificatePath: string, privateKeyPath: string): Promise<void> {
  await execFileAsync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    privateKeyPath,
    '-out',
    certificatePath,
    '-subj',
    '/CN=test.local',
    '-days',
    '1',
  ]);
}

async function waitForHttp(port: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await getHttpResponse(port, '/healthz')).statusCode === 200) return;
    } catch {
      // Nginx is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for host-proxy Nginx');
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

async function waitForHttps(port: string, containerName: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await getHttpsResponse(port, '/healthz')).statusCode === 200) return;
    } catch {
      // Nginx is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const [{ stdout: state }, { stderr: logs }] = await Promise.all([
    execFileAsync('docker', ['inspect', '--format', '{{json .State}}', containerName]),
    execFileAsync('docker', ['logs', containerName]),
  ]);
  throw new Error(`Timed out waiting for TLS Nginx\n${state.trim()}\n${logs.trim()}`);
}

async function getHttpsResponse(
  port: string,
  path: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ headers: Record<string, string | string[] | undefined>; statusCode?: number }> {
  return await new Promise((resolve, reject) => {
    const clientRequest = httpsRequest(
      {
        headers: { host: 'test.local', ...headers },
        host: '127.0.0.1',
        path,
        port,
        rejectUnauthorized: false,
        servername: 'test.local',
      },
      (response) => {
        response.resume();
        response.once('end', () => {
          resolve({ headers: response.headers, statusCode: response.statusCode });
        });
      },
    );
    clientRequest.once('error', reject);
    clientRequest.end();
  });
}

async function getHttpResponse(
  port: string,
  path: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ headers: Record<string, string | string[] | undefined>; statusCode?: number }> {
  return await new Promise((resolve, reject) => {
    const clientRequest = httpRequest(
      {
        headers: { host: 'test.local', ...headers },
        host: '127.0.0.1',
        path,
        port,
      },
      (response) => {
        response.resume();
        response.once('end', () => {
          resolve({ headers: response.headers, statusCode: response.statusCode });
        });
      },
    );
    clientRequest.once('error', reject);
    clientRequest.end();
  });
}

async function stopContainer(name: string): Promise<void> {
  try {
    await execFileAsync('docker', ['rm', '--force', name]);
  } catch {
    // The container may already have stopped and removed itself.
  }
}

async function removeNetwork(name: string): Promise<void> {
  try {
    await execFileAsync('docker', ['network', 'rm', name]);
  } catch {
    // The network may already have been removed.
  }
}
