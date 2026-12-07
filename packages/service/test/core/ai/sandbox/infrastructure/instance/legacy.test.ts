import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { sandboxMigrationId, SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import * as dialectModule from '@fastgpt/service/common/db/dialect';
import {
  findExistingSandboxVolumeClaimNames,
  findLegacySandboxInstanceBySandboxId,
  findLegacySandboxInstancesBySandboxIds,
  hasPendingLegacySandboxInstance
} from '@fastgpt/service/core/ai/sandbox/infrastructure/instance/legacy';
import {
  getLegacySandboxInstanceCollection,
  LEGACY_SANDBOX_INSTANCE_COLLECTION_NAME
} from '@fastgpt/service/core/ai/sandbox/legacy/mongo/v2Collection';
import { getSandboxInstanceCollection } from '@test/utils/sandboxInstanceFixture';
import { getSystemMigrationStateCollection } from '@test/utils/systemMigrationFixture';

const prefix = 'sandbox-legacy-bridge-test-';
const oldDate = new Date('2026-01-01T00:00:00.000Z');

const createAppIdentity = () => {
  const id = getNanoid();
  return {
    sandboxId: `${prefix}sb-${id}`,
    sourceId: `${prefix}app-${id}`,
    userId: `${prefix}user-${id}`
  };
};

describe('sandbox v2 legacy bridge and dialect gating', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await getSandboxInstanceCollection().deleteMany({ sandboxId: { $regex: `^${prefix}` } });
    await getLegacySandboxInstanceCollection().deleteMany({ sandboxId: { $regex: `^${prefix}` } });
    await getSystemMigrationStateCollection().deleteOne({ _id: sandboxMigrationId });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps legacy v2 collection handle isolated on agent_sandbox_instances_v2', () => {
    expect(LEGACY_SANDBOX_INSTANCE_COLLECTION_NAME).toBe('agent_sandbox_instances_v2');
    expect(getLegacySandboxInstanceCollection().collectionName).toBe('agent_sandbox_instances_v2');
  });

  it('unions volume claimNames from both v3 and read-only v2 collections', async () => {
    const v3Identity = createAppIdentity();
    const v2Identity = createAppIdentity();

    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...v3Identity,
      teamId: 'team-vol',
      status: SandboxInstanceStatusEnum.running,
      storage: {
        volumes: [
          { name: 'workspace', claimName: 'fastgpt-session-v3-claim', mountPath: '/home/sandbox' }
        ]
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });
    await getLegacySandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...v2Identity,
      teamId: 'team-vol',
      status: SandboxInstanceStatusEnum.stopped,
      storage: {
        volumes: [
          { name: 'workspace', claimName: 'fastgpt-session-v2-claim', mountPath: '/workspace' }
        ]
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });

    const found = await findExistingSandboxVolumeClaimNames([
      'fastgpt-session-v3-claim',
      'fastgpt-session-v2-claim',
      'fastgpt-session-orphan-claim'
    ]);
    expect(found).toEqual(new Set(['fastgpt-session-v3-claim', 'fastgpt-session-v2-claim']));
  });

  it('gates pending legacy v2 records only before sandboxMigrationId succeeds and exposes read-only v2 lookups', async () => {
    const appIdentity = createAppIdentity();
    const deletingIdentity = createAppIdentity();
    const skillId = `${prefix}skill-${getNanoid()}`;
    const skillSandboxId = `${prefix}skill-sb-${getNanoid()}`;
    const migrationStateCol = getSystemMigrationStateCollection();

    await getLegacySandboxInstanceCollection().insertMany([
      {
        provider: 'sealosdevbox',
        sourceType: ChatSourceTypeEnum.app,
        ...appIdentity,
        status: SandboxInstanceStatusEnum.running,
        lastActiveAt: oldDate,
        createdAt: oldDate
      },
      {
        provider: 'sealosdevbox',
        sourceType: ChatSourceTypeEnum.app,
        ...deletingIdentity,
        status: SandboxInstanceStatusEnum.deleting,
        lastActiveAt: oldDate,
        createdAt: oldDate
      },
      {
        provider: 'opensandbox',
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        userId: ChatSourceTypeEnum.skillEdit,
        sandboxId: skillSandboxId,
        status: SandboxInstanceStatusEnum.stopped,
        lastActiveAt: oldDate,
        createdAt: oldDate
      }
    ]);

    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appIdentity.sourceId,
        userId: appIdentity.userId
      })
    ).resolves.toBe(true);
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appIdentity.sourceId,
        userId: 'other-user'
      })
    ).resolves.toBe(false);
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: deletingIdentity.sourceId,
        userId: deletingIdentity.userId
      })
    ).resolves.toBe(false);
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId
      })
    ).resolves.toBe(true);

    await migrationStateCol.insertOne({
      _id: sandboxMigrationId,
      status: SystemMigrationStatusEnum.failed
    });
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appIdentity.sourceId,
        userId: appIdentity.userId
      })
    ).resolves.toBe(true);

    await migrationStateCol.updateOne(
      { _id: sandboxMigrationId },
      { $set: { status: SystemMigrationStatusEnum.succeeded } }
    );
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appIdentity.sourceId,
        userId: appIdentity.userId
      })
    ).resolves.toBe(false);
    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId
      })
    ).resolves.toBe(false);

    const legacyDocs = await findLegacySandboxInstancesBySandboxIds([
      appIdentity.sandboxId,
      skillSandboxId,
      `${prefix}missing`
    ]);
    expect(legacyDocs.map((item) => item.sandboxId).sort()).toEqual(
      [appIdentity.sandboxId, skillSandboxId].sort()
    );
    expect(
      (await findLegacySandboxInstanceBySandboxId({ sandboxId: skillSandboxId }))?.status
    ).toBe(SandboxInstanceStatusEnum.stopped);
    expect(
      await findLegacySandboxInstanceBySandboxId({ sandboxId: `${prefix}missing` })
    ).toBeNull();
  });

  it('short-circuits all legacy v2 queries without touching Mongo when hasLegacyMongoSource is false', async () => {
    const v3Identity = createAppIdentity();
    const v2Identity = createAppIdentity();
    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...v3Identity,
      teamId: 'team-ob',
      status: SandboxInstanceStatusEnum.running,
      storage: {
        volumes: [
          { name: 'workspace', claimName: 'fastgpt-session-v3-only', mountPath: '/home/sandbox' }
        ]
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });
    await getLegacySandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      ...v2Identity,
      teamId: 'team-ob',
      status: SandboxInstanceStatusEnum.running,
      storage: {
        volumes: [
          { name: 'workspace', claimName: 'fastgpt-session-v2-ignored', mountPath: '/workspace' }
        ]
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });

    vi.spyOn(dialectModule, 'hasLegacyMongoSource').mockReturnValue(false);

    await expect(
      hasPendingLegacySandboxInstance({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: v2Identity.sourceId,
        userId: v2Identity.userId
      })
    ).resolves.toBe(false);
    await expect(findLegacySandboxInstancesBySandboxIds([v2Identity.sandboxId])).resolves.toEqual(
      []
    );
    await expect(
      findLegacySandboxInstanceBySandboxId({ sandboxId: v2Identity.sandboxId })
    ).resolves.toBeNull();
    await expect(
      findExistingSandboxVolumeClaimNames(['fastgpt-session-v3-only', 'fastgpt-session-v2-ignored'])
    ).resolves.toEqual(new Set(['fastgpt-session-v3-only']));
  });
});
