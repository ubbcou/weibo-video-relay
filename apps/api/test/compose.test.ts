import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

describe('Docker Compose degradation boundary', () => {
  it('starts the public edge without waiting for download-admission readiness', async () => {
    const compose = await readFile(new URL('../../../compose.yaml', import.meta.url), 'utf8');
    const edgeService = compose.match(/\n  edge:\n([\s\S]*?)\n  api:\n/)?.[1];

    expect(edgeService).toContain('condition: service_started');
    expect(edgeService).not.toContain('condition: service_healthy');
  });

  it('persists Redis state and gives core services bounded health and restart recovery', async () => {
    const compose = await readFile(new URL('../../../compose.yaml', import.meta.url), 'utf8');
    const api = compose.match(/\n  api:\n([\s\S]*?)\n  worker:\n/)?.[1] ?? '';
    const worker = compose.match(/\n  worker:\n([\s\S]*?)\n  redis:\n/)?.[1] ?? '';
    const redis = compose.match(/\n  redis:\n([\s\S]*?)\nvolumes:\n/)?.[1] ?? '';

    for (const service of [api, worker, redis]) {
      expect(service).toContain('restart: unless-stopped');
      expect(service).toContain('healthcheck:');
      expect(service).toContain('start_period:');
    }
    expect(redis).toContain("'--appendonly'");
    expect(redis).toContain("'--appendfsync'");
    expect(redis).toContain('redis-data:/data');
    expect(api).toContain("'--terminate-unresponsive'");
    expect(worker).toContain("'--terminate-unhealthy'");
    expect(redis).toContain('kill -TERM 1');
  });

  it('only publishes the edge and bounds resources and local logs on a 2-core host', async () => {
    const compose = await readFile(new URL('../../../compose.yaml', import.meta.url), 'utf8');
    const edge = compose.match(/\n  edge:\n([\s\S]*?)\n  api:\n/)?.[1] ?? '';
    const api = compose.match(/\n  api:\n([\s\S]*?)\n  worker:\n/)?.[1] ?? '';
    const worker = compose.match(/\n  worker:\n([\s\S]*?)\n  redis:\n/)?.[1] ?? '';
    const redis = compose.match(/\n  redis:\n([\s\S]*?)\nvolumes:\n/)?.[1] ?? '';

    expect(edge).toContain('ports:');
    for (const service of [api, worker, redis]) {
      expect(service).not.toContain('ports:');
      expect(service).toContain('cpus:');
      expect(service).toContain('mem_limit:');
      expect(service).toContain('pids_limit:');
      expect(service).toContain('driver: local');
      expect(service).toContain('max-size: 10m');
      expect(service).toContain("max-file: '3'");
    }
    expect(worker).toContain('cpus: 1.50');
    expect(worker).toContain('mem_limit: 1536m');
    expect(edge).toContain('${EDGE_IMAGE_REF:-ifnet-video-relay-edge:local}');
    expect(api).toContain('${APP_IMAGE_REF:-ifnet-video-relay-app:local}');
    expect(worker).toContain('${APP_IMAGE_REF:-ifnet-video-relay-app:local}');
  });

  it('defines a fail-closed standalone TLS edge, automatic renewal, required secrets, and stable volumes', async () => {
    const [compose, nginx] = await Promise.all([
      readFile(new URL('../../../compose.production.yaml', import.meta.url), 'utf8'),
      readFile(new URL('../../../infra/nginx/production.conf.template', import.meta.url), 'utf8'),
    ]);

    expect(compose).toContain("'443:443'");
    expect(compose).toContain(
      'PREVIEW_TOKEN_SECRET: ${PREVIEW_TOKEN_SECRET:?PREVIEW_TOKEN_SECRET is required}',
    );
    expect(compose).toContain(
      'VISITOR_SUBJECT_SECRET: ${VISITOR_SUBJECT_SECRET:?VISITOR_SUBJECT_SECRET is required}',
    );
    expect(compose).toContain('certbot/certbot:v5.2.2');
    expect(compose).toContain('restart: unless-stopped');
    expect(compose).toContain('letsencrypt:/etc/letsencrypt');
    expect(nginx).toContain('listen 443 ssl default_server');
    expect(nginx).toContain('return 444;');
    expect(nginx).toContain('return 301 https://${APP_DOMAIN}$request_uri;');
    expect(nginx).toContain('location /protected-downloads/');
    expect(nginx).toContain('internal;');
    expect(nginx).toContain('add_header Accept-Ranges bytes always;');
  });

  it('supports a loopback-only edge behind the existing production host Nginx', async () => {
    const [compose, innerNginx, hostNginx, defaultHost] = await Promise.all([
      readFile(new URL('../../../compose.host-production.yaml', import.meta.url), 'utf8'),
      readFile(new URL('../../../infra/nginx/host-proxy.conf.template', import.meta.url), 'utf8'),
      readFile(new URL('../../../infra/host-nginx/wb.ifnet.top.conf', import.meta.url), 'utf8'),
      readFile(
        new URL('../../../infra/host-nginx/00-default-reject.conf', import.meta.url),
        'utf8',
      ),
    ]);

    expect(compose).toContain('${APP_BIND_ADDRESS:-127.0.0.1}');
    expect(compose).toContain('${APP_PORT:-18080}:80');
    expect(compose).toContain('/opt/ifnet/start-host-proxy.sh');
    expect(compose).toContain('--header="Host: $${APP_DOMAIN}"');
    expect(compose).toContain(
      'PREVIEW_TOKEN_SECRET: ${PREVIEW_TOKEN_SECRET:?PREVIEW_TOKEN_SECRET is required}',
    );
    expect(compose).toContain(
      'VISITOR_SUBJECT_SECRET: ${VISITOR_SUBJECT_SECRET:?VISITOR_SUBJECT_SECRET is required}',
    );
    expect(innerNginx).toContain('proxy_set_header X-Forwarded-For $http_x_forwarded_for;');
    expect(innerNginx).toContain('location /protected-downloads/');
    expect(innerNginx).toContain('internal;');
    expect(hostNginx).toContain('proxy_pass http://127.0.0.1:18080;');
    expect(hostNginx).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
    expect(hostNginx).toContain('add_header Accept-Ranges bytes always;');
    expect(hostNginx).toContain('/etc/letsencrypt/live/wb.ifnet.top/fullchain.pem');
    expect(defaultHost).toContain('ssl_reject_handshake on;');
  });

  it('restarts the existing production containers after a state backup', async () => {
    const backup = await readFile(
      new URL('../../../scripts/backup-production.sh', import.meta.url),
      'utf8',
    );

    expect(backup).toContain('compose start redis');
    expect(backup).toContain('compose start api worker');
    expect(backup).toContain('wait_for_healthy "$service"');
    expect(backup).toContain('identity-record-counts.txt');
    expect(backup).toContain("count_identity_records 'identity:v1:member:*'");
    expect(backup).toContain("count_identity_records 'identity:v1:credential:*'");
    expect(backup).toContain("count_identity_records 'identity:v1:session:*'");
    expect(backup).toContain('"$backup_directory/identity-record-counts.txt"');
    expect(backup).not.toContain('compose up -d >/dev/null 2>&1 || true');
  });
});
