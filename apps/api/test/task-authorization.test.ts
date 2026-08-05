import { describe, expect, it } from 'vitest';

import {
  createTaskAuthorization,
  createTaskAuthorizationFromV2,
  parseStoredTaskAuthorization,
  taskAuthorizationMatches,
} from '../src/download/task-authorization.js';

describe('task authorization V2', () => {
  it('requires both the stable owner subject and task token hash', () => {
    const stored = createTaskAuthorization('member:member-1', 'token-hash');

    expect(
      taskAuthorizationMatches(stored, {
        ownerSubject: 'member:member-1',
        tokenHash: 'token-hash',
      }),
    ).toBe(true);
    expect(
      taskAuthorizationMatches(stored, {
        ownerSubject: 'member:member-2',
        tokenHash: 'token-hash',
      }),
    ).toBe(false);
    expect(
      taskAuthorizationMatches(stored, {
        ownerSubject: 'member:member-1',
        tokenHash: 'other-token-hash',
      }),
    ).toBe(false);
  });

  it('decodes only complete V2 authorization records', () => {
    const stored = createTaskAuthorization('member:member-1', 'token-hash');

    expect(parseStoredTaskAuthorization(stored)).toEqual(stored);
    expect(createTaskAuthorizationFromV2(stored, 'other-token-hash')).toEqual(
      createTaskAuthorization('member:member-1', 'other-token-hash'),
    );
    expect(
      parseStoredTaskAuthorization({
        authorizationHash: stored.authorizationHash,
        clientIp: '203.0.113.8',
      }),
    ).toBeNull();
    expect(
      parseStoredTaskAuthorization({
        authorizationHash: stored.authorizationHash,
        authorizationVersion: 2,
      }),
    ).toBeNull();
  });
});
