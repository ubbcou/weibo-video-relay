import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

describe('production deployment workflow', () => {
  it('publishes commit-addressed GHCR images only after verification', async () => {
    const workflow = await readWorkflow();

    expect(workflow).toContain('needs: verify');
    expect(workflow).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(workflow).toContain('git merge-base --is-ancestor');
    expect(workflow).toContain('docker manifest inspect');
    expect(workflow).toContain('packages: write');
    expect(workflow).toContain('ghcr.io/$repository');
    expect(workflow).toContain('${GITHUB_SHA}');
    expect(workflow).not.toContain(':latest');
  });

  it('protects production secrets and refuses unknown SSH hosts', async () => {
    const workflow = await readWorkflow();

    expect(workflow).toContain('name: production');
    expect(workflow).toContain('PRODUCTION_SSH_PRIVATE_KEY');
    expect(workflow).toContain('PRODUCTION_SSH_KNOWN_HOSTS');
    expect(workflow).toContain('StrictHostKeyChecking=yes');
    expect(workflow).toContain('ssh-keygen -F');
    expect(workflow).not.toContain('ssh-keyscan');
    expect(workflow).toContain('cancel-in-progress: false');
  });

  it('pulls the exact published revision on the production host', async () => {
    const workflow = await readWorkflow();

    expect(workflow).toContain('git checkout --detach "$release_tag"');
    expect(workflow).toContain('export RELEASE_TAG="$release_tag"');
    expect(workflow).toContain('export DEPLOY_STRATEGY=pull');
    expect(workflow).toContain('./scripts/deploy-production.sh');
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

  it('validates and forwards privileged quota Environment Variables to production', async () => {
    const workflow = await readWorkflow();

    for (const name of [
      'PRIVILEGED_IPS',
      'PRIVILEGED_DOWNLOAD_DAILY_LIMIT',
      'PRIVILEGED_DOWNLOAD_MINUTE_LIMIT',
      'PRIVILEGED_PREVIEW_DAILY_LIMIT',
      'PRIVILEGED_PREVIEW_MINUTE_LIMIT',
    ]) {
      expect(workflow).toContain(`${name}: \${{ vars.${name}`);
      expect(workflow).toContain(`export ${name}=`);
    }
    expect(workflow).toContain('[[ "$PRIVILEGED_IPS" = - ||');
    expect(workflow).toContain('[[ "$limit" =~ ^[1-9][0-9]*$ ]]');
  });

  it('scans the working tree and complete Git history for secrets within a fixed timeout', async () => {
    const workflow = await readWorkflow();
    const verifyJob = workflow.slice(workflow.indexOf('  verify:'), workflow.indexOf('  publish:'));

    expect(verifyJob).toContain('fetch-depth: 0');
    expect(verifyJob).toContain('name: Scan working tree and Git history for secrets');
    expect(verifyJob).toContain('run: pnpm secrets:scan');
    expect(verifyJob).toContain("SECRET_SCAN_TIMEOUT_MS: '300000'");
  });
});

async function readWorkflow(): Promise<string> {
  return readFile(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
}

async function readDeploymentScript(): Promise<string> {
  return readFile(new URL('../../../scripts/deploy-production.sh', import.meta.url), 'utf8');
}
