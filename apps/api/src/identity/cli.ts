import type { IdentityAdministration } from './administration.js';
import { asCredentialId, asMemberId } from './model.js';

export interface IdentityCliDependencies {
  administration: IdentityAdministration;
  now: () => number;
  stderr: (value: string) => void;
  stdout: (value: string) => void;
}

export const IDENTITY_CLI_USAGE = [
  'Usage:',
  '  wb-identity member invite --name <display-name> --device <device-name>',
  '  wb-identity member create --name <display-name> --profile member',
  '  wb-identity member list',
  '  wb-identity member suspend <member-id>',
  '  wb-identity member activate <member-id>',
  '  wb-identity credential issue <member-id> --label <device-name>',
  '  wb-identity credential list <member-id>',
  '  wb-identity credential revoke <credential-id>',
  '  wb-identity session revoke-all <member-id>',
].join('\n');

export async function runIdentityCli(
  arguments_: readonly string[],
  dependencies: IdentityCliDependencies,
): Promise<number> {
  try {
    if (arguments_.length === 1 && arguments_[0] === '--help') {
      dependencies.stdout(`${IDENTITY_CLI_USAGE}\n`);
      return 0;
    }
    const [resource, action, id, ...options] = arguments_;
    if (resource === 'member' && action === 'invite') {
      const allOptions = [id, ...options];
      return output(
        dependencies,
        await dependencies.administration.inviteMember({
          deviceLabel: readOption(allOptions, '--device'),
          displayName: readOption(allOptions, '--name'),
          now: dependencies.now(),
        }),
      );
    }
    if (resource === 'member' && action === 'create') {
      const allOptions = [id, ...options];
      const displayName = readOption(allOptions, '--name');
      const profile = readOption(allOptions, '--profile');
      if (profile !== 'member') return usage(dependencies);
      return output(
        dependencies,
        await dependencies.administration.createMember({
          displayName,
          now: dependencies.now(),
        }),
      );
    }
    if (resource === 'member' && action === 'list' && id === undefined) {
      return output(dependencies, await dependencies.administration.listMembers());
    }
    if (resource === 'member' && (action === 'suspend' || action === 'activate') && id) {
      return output(
        dependencies,
        await dependencies.administration.setMemberStatus(
          asMemberId(id),
          action === 'suspend' ? 'suspended' : 'active',
          dependencies.now(),
        ),
      );
    }
    if (resource === 'credential' && action === 'issue' && id) {
      const issued = await dependencies.administration.issueCredential({
        label: readOption(options, '--label'),
        memberId: asMemberId(id),
        now: dependencies.now(),
      });
      dependencies.stdout(
        `${JSON.stringify({ credential: issued.credential, accessKey: issued.accessKey })}\n`,
      );
      return 0;
    }
    if (resource === 'credential' && action === 'list' && id) {
      return output(
        dependencies,
        await dependencies.administration.listCredentials(asMemberId(id)),
      );
    }
    if (resource === 'credential' && action === 'revoke' && id) {
      return output(
        dependencies,
        await dependencies.administration.revokeCredential(asCredentialId(id), dependencies.now()),
      );
    }
    if (resource === 'session' && action === 'revoke-all' && id) {
      return output(dependencies, {
        deleted: await dependencies.administration.revokeAllSessions(asMemberId(id)),
        memberId: id,
      });
    }
    return usage(dependencies);
  } catch (error) {
    dependencies.stderr(`${error instanceof Error ? error.message : 'identity command failed'}\n`);
    return 1;
  }
}

function readOption(arguments_: readonly (string | undefined)[], name: string): string {
  const index = arguments_.indexOf(name);
  const value = index === -1 ? undefined : arguments_[index + 1];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function output(dependencies: IdentityCliDependencies, value: unknown): number {
  dependencies.stdout(`${JSON.stringify(value, null, 2)}\n`);
  return 0;
}

function usage(dependencies: IdentityCliDependencies): number {
  dependencies.stderr(`${IDENTITY_CLI_USAGE}\n`);
  return 2;
}
