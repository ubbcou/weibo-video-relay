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
});

async function readWorkflow(): Promise<string> {
  return readFile(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
}
