// The contract of the admin exports: only what stays true however a function is written.
import { expect, it } from 'vitest';
import * as domain from '../src/index.ts';

it('exports every admin function', () => {
  const names = [
    'getMe',
    'setCurrentWorkspace',
    'createOrganization',
    'createWorkspace',
    'listMembers',
    'addMember',
    'removeMember',
    'listGroups',
    'createGroup',
    'deleteGroup',
    'listGroupMembers',
    'addGroupMember',
    'removeGroupMember',
    'listAgents',
    'createAgent',
    'deleteAgent',
    'listKeys',
    'createKey',
    'revokeKey',
    'listGrants',
    'putGrant',
    'deleteGrant',
    'listAudit',
    'verifyAudit',
    'revokeWorkspaceKey',
    'exportWorkspace',
    'deleteWorkspace',
  ];
  const exported = domain as Record<string, unknown>;
  expect(names.filter((name) => typeof exported[name] !== 'function')).toEqual([]);
});
