import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

describe('production deployment workflow', () => {
  it('publishes and signs commit-addressed GHCR images only after verification', async () => {
    const workflow = await readWorkflow();

    expect(workflow).toContain('needs: verify');
    expect(workflow).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(workflow).toContain('git merge-base --is-ancestor');
    expect(workflow).toContain('docker manifest inspect');
    expect(workflow).toContain('packages: write');
    expect(workflow).toContain('id-token: write');
    expect(workflow).toContain('ghcr.io/$repository');
    expect(workflow).toContain('${GITHUB_SHA}');
    expect(workflow).toContain('cosign sign --yes "$APP_REF" "$EDGE_REF"');
    expect(workflow).toContain('docker buildx imagetools inspect');
    expect(workflow).not.toContain(':latest');
  });

  it('removes CI access to the production SSH service', async () => {
    const [workflow, promotion] = await Promise.all([readWorkflow(), readPromotionWorkflow()]);

    for (const source of [workflow, promotion]) {
      expect(source).not.toContain('PRODUCTION_SSH_PRIVATE_KEY');
      expect(source).not.toContain('PRODUCTION_SSH_KNOWN_HOSTS');
      expect(source).not.toContain('ssh-keyscan');
      expect(source).not.toMatch(/\bssh\s/);
    }
    expect(promotion).toContain('name: production');
    expect(promotion).toContain('cancel-in-progress: false');
  });

  it('publishes an environment-approved signed deployment intent', async () => {
    const promotion = await readPromotionWorkflow();

    expect(promotion).toContain('workflow_dispatch:');
    expect(promotion).toContain('environment:');
    expect(promotion).toContain('id-token: write');
    expect(promotion).toContain('cosign verify');
    expect(promotion).toContain('oras push');
    expect(promotion).toContain('production-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}');
    expect(promotion).toContain('deployment-intent.json');
    expect(promotion).toContain('cosign sign --yes "$intent_ref"');
    expect(promotion).toContain('cd "$intent_directory"');
    expect(promotion).not.toContain('--disable-path-validation');
    expect(promotion).not.toContain(':production');
  });

  it('retries transient image pull failures before replacing production services', async () => {
    const script = await readDeploymentScript();

    expect(script).toContain('while ! compose pull "$@"');
    expect(script).toContain('if [ "$attempt" -ge 4 ]');
    expect(script).toContain('delay=$((attempt * 10))');
    expect(script.indexOf('pull_images edge api worker redis')).toBeLessThan(
      script.indexOf('compose up -d --remove-orphans'),
    );
  });

  it('keeps production configuration local while reconciling signed image digests', async () => {
    const agent = await readReleaseAgent();

    expect(agent).toContain('ENV_FILE:-/etc/wb-release-agent/production.env');
    expect(agent).toContain('export APP_IMAGE_REF="$app_image"');
    expect(agent).toContain('export EDGE_IMAGE_REF="$edge_image"');
    expect(agent).toContain('attempting automatic rollback');
    expect(agent).not.toContain('PRIVILEGED_IPS=');
  });

  it('scans the working tree and complete Git history for secrets within a fixed timeout', async () => {
    const workflow = await readWorkflow();
    const verifyJob = workflow.slice(workflow.indexOf('  verify:'), workflow.indexOf('  publish:'));

    expect(verifyJob).toContain('fetch-depth: 0');
    expect(verifyJob).toContain('name: Scan working tree and Git history for secrets');
    expect(verifyJob).toContain('run: pnpm secrets:scan');
    expect(verifyJob).toContain("SECRET_SCAN_TIMEOUT_MS: '300000'");
  });

  it('installs and smoke-tests the private identity command in the application image', async () => {
    const [workflow, dockerfile, wrapper] = await Promise.all([
      readWorkflow(),
      readFile(new URL('../../../infra/node/Dockerfile', import.meta.url), 'utf8'),
      readFile(new URL('../../../infra/node/wb-identity', import.meta.url), 'utf8'),
    ]);

    expect(dockerfile).toContain(
      'install -m 755 infra/node/wb-identity /usr/local/bin/wb-identity',
    );
    expect(wrapper).toContain('node /app/apps/api/dist/identity-cli.js "$@"');
    expect(workflow).toContain('run: sh scripts/smoke-application-image.sh');
  });
});

async function readWorkflow(): Promise<string> {
  return readFile(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
}

async function readPromotionWorkflow(): Promise<string> {
  return readFile(
    new URL('../../../.github/workflows/promote-production.yml', import.meta.url),
    'utf8',
  );
}

async function readDeploymentScript(): Promise<string> {
  return readFile(new URL('../../../scripts/deploy-production.sh', import.meta.url), 'utf8');
}

async function readReleaseAgent(): Promise<string> {
  return readFile(new URL('../../../scripts/wb-release-agent.sh', import.meta.url), 'utf8');
}
