import { describe, expect, it, vi } from 'vitest';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { transferMemberOutLinks } from '@fastgpt/service/support/outLink/service';

const TEAM_ID = '507f1f77bcf86cd799439001';
const FROM_TMB_ID = '507f1f77bcf86cd799439002';
const TO_TMB_ID = '507f1f77bcf86cd799439003';
const OTHER_OWNER_ID = '507f1f77bcf86cd799439004';
const APP_OWNED = '507f1f77bcf86cd799439011';
const APP_SHARED_A = '507f1f77bcf86cd799439012';
const APP_SHARED_B = '507f1f77bcf86cd799439013';
const APP_ORPHAN = '507f1f77bcf86cd799439014';

const createFakeRepo = () => {
  const transferOwnerByApps = vi.fn<OutLinkRepository['transferOwnerByApps']>(async () => 1);
  const findOwnerTransferCandidates = vi.fn<OutLinkRepository['findOwnerTransferCandidates']>(
    async () => []
  );
  const transferOwnerByIds = vi.fn<OutLinkRepository['transferOwnerByIds']>(async () => 1);

  return {
    repo: {
      transferOwnerByApps,
      findOwnerTransferCandidates,
      transferOwnerByIds
    },
    transferOwnerByApps,
    findOwnerTransferCandidates,
    transferOwnerByIds
  };
};

describe('transferMemberOutLinks (L0 unit)', () => {
  it('transfers owned app outlinks and groups remaining outlinks by each app owner', async () => {
    const { repo, transferOwnerByApps, findOwnerTransferCandidates, transferOwnerByIds } =
      createFakeRepo();

    findOwnerTransferCandidates.mockResolvedValueOnce([
      { _id: '507f1f77bcf86cd799439021', appId: APP_SHARED_A },
      { _id: '507f1f77bcf86cd799439022', appId: APP_SHARED_B },
      { _id: '507f1f77bcf86cd799439023', appId: APP_ORPHAN }
    ]);

    const findAppOwners = vi.fn(
      async () =>
        new Map<string, string>([
          [APP_SHARED_A, OTHER_OWNER_ID.toUpperCase()],
          [APP_SHARED_B, OTHER_OWNER_ID],
          [APP_ORPHAN, FROM_TMB_ID]
        ])
    );

    await transferMemberOutLinks({
      teamId: TEAM_ID,
      fromTmbId: FROM_TMB_ID.toUpperCase(),
      toTmbId: TO_TMB_ID,
      ownedAppIds: [APP_OWNED],
      findAppOwners,
      outLinkRepo: repo
    });

    expect(transferOwnerByApps).toHaveBeenCalledExactlyOnceWith({
      teamId: TEAM_ID,
      fromTmbId: FROM_TMB_ID,
      toTmbId: TO_TMB_ID,
      appIds: [APP_OWNED],
      tx: undefined
    });
    expect(findOwnerTransferCandidates).toHaveBeenCalledExactlyOnceWith({
      teamId: TEAM_ID,
      tmbId: FROM_TMB_ID,
      tx: undefined
    });
    expect(findAppOwners).toHaveBeenCalledExactlyOnceWith({
      teamId: TEAM_ID,
      appIds: [APP_SHARED_A, APP_SHARED_B, APP_ORPHAN],
      tx: undefined
    });
    expect(transferOwnerByIds).toHaveBeenCalledExactlyOnceWith({
      teamId: TEAM_ID,
      ids: ['507f1f77bcf86cd799439021', '507f1f77bcf86cd799439022'],
      expectedTmbId: FROM_TMB_ID,
      nextTmbId: OTHER_OWNER_ID,
      tx: undefined
    });
  });

  it('skips ownedAppIds update and findAppOwners lookup when no owned apps or remaining links exist', async () => {
    const { repo, transferOwnerByApps, findOwnerTransferCandidates, transferOwnerByIds } =
      createFakeRepo();
    const findAppOwners = vi.fn(async () => new Map<string, string>());

    await transferMemberOutLinks({
      teamId: TEAM_ID,
      fromTmbId: FROM_TMB_ID,
      toTmbId: TO_TMB_ID,
      ownedAppIds: [],
      findAppOwners,
      outLinkRepo: repo
    });

    expect(transferOwnerByApps).not.toHaveBeenCalled();
    expect(findOwnerTransferCandidates).toHaveBeenCalledTimes(1);
    expect(findAppOwners).not.toHaveBeenCalled();
    expect(transferOwnerByIds).not.toHaveBeenCalled();
  });
});
