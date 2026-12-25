import { describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppRegistrationRepoToken } from '@fastgpt/dal/db/repos/appRegistration/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getActiveTestDbDialect, insertActiveTestRawRow } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { Types } from '@fastgpt/service/common/mongo';
import {
  seedTestApp,
  seedTestDatasetAndCollection,
  seedTestTeamMember
} from '@test/utils/dalTestFixture';

describe('root dual-dialect test infra (globalSetup + setup + dalTestFixture)', () => {
  const expectedDialect =
    process.env.FASTGPT_TEST_DB_DIALECT?.trim() === 'oceanbase' ? 'oceanbase' : 'mongo';
  let leakedAppId = '';
  let leakedTeamId = '';
  let leakedRawRegistrationId = '';

  it('activates the requested dialect without ambient cross-dialect fallback', () => {
    expect(getActiveTestDbDialect()).toBe(expectedDialect);
    if (expectedDialect === 'oceanbase') {
      expect(() => getDbRuntime('mongo')).toThrow(/No "mongo" DbRuntime is configured/);
      expect(process.env.MONGODB_URI).toBeUndefined();
      expect(process.env.OCEANBASE_DB_URI).toBeTruthy();
    } else {
      expect(process.env.MONGODB_URI).toBeTruthy();
    }
  });

  it('seeds team member, app, dataset, and collection via Repo tokens and supports real rollback + afterCommit', async () => {
    const member = await seedTestTeamMember();
    leakedTeamId = member.teamId;

    // 同一测试同一秒内连续调用不得因 ID 截断撞 users.username 唯一键。
    const teammate = await seedTestTeamMember({ teamId: member.teamId });
    const otherTenantMember = await seedTestTeamMember();
    expect(new Set([member.username, teammate.username, otherTenantMember.username]).size).toBe(3);
    expect(teammate.teamId).toBe(member.teamId);
    expect(otherTenantMember.teamId).not.toBe(member.teamId);

    const app = await seedTestApp({ teamId: member.teamId, tmbId: member.tmbId, name: 'Seed App' });
    leakedAppId = app._id;

    const { dataset, collection, scope } = await seedTestDatasetAndCollection({
      teamId: member.teamId,
      tmbId: member.tmbId,
      datasetName: 'Seed Dataset',
      collectionName: 'Seed Collection'
    });

    expect(scope).toEqual({
      teamId: member.teamId,
      tmbId: member.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id
    });
    expect(
      await injectRepo(TeamMemberRepoToken).findByTeamAndId({
        teamId: member.teamId,
        id: member.tmbId
      })
    ).toBeTruthy();
    expect(
      await injectRepo(AppRepoToken).findActiveById({ teamId: member.teamId, id: app._id })
    ).toBeTruthy();
    expect(
      await injectRepo(DatasetRepoToken).findById({
        teamId: member.teamId,
        id: dataset._id,
        activeOnly: true
      })
    ).toBeTruthy();
    expect(
      await injectRepo(DatasetCollectionRepoToken).findById({
        teamId: member.teamId,
        id: collection._id
      })
    ).toBeTruthy();

    const committedEvents: string[] = [];
    const committedApp = await runInTransaction(
      async (tx) => {
        expect(tx.dialect).toBe(expectedDialect);
        tx.afterCommit(() => {
          committedEvents.push('committed');
        });
        return seedTestApp({
          teamId: member.teamId,
          tmbId: member.tmbId,
          name: 'Committed App',
          tx
        });
      },
      { repos: [AppRepoToken] }
    );
    expect(committedEvents).toEqual(['committed']);
    expect(
      await injectRepo(AppRepoToken).findActiveById({
        teamId: member.teamId,
        id: committedApp._id
      })
    ).toBeTruthy();

    const rolledBackEvents: string[] = [];
    let rolledBackAppId = '';
    await expect(
      runInTransaction(
        async (tx) => {
          tx.afterCommit(() => {
            rolledBackEvents.push('should-not-run');
          });
          const created = await seedTestApp({
            teamId: member.teamId,
            tmbId: member.tmbId,
            name: 'Rolled Back App',
            tx
          });
          rolledBackAppId = created._id;
          throw new Error('rollback-probe');
        },
        { repos: [AppRepoToken] }
      )
    ).rejects.toThrow('rollback-probe');
    expect(rolledBackEvents).toEqual([]);
    expect(
      await injectRepo(AppRepoToken).findActiveById({
        teamId: member.teamId,
        id: rolledBackAppId
      })
    ).toBeNull();

    // 验证 insertActiveTestRawRow 兼容双引擎并纳入用例后脏清理。
    const rawId = createEntityId();
    leakedRawRegistrationId = rawId;
    const rawTime = new Date('2026-01-01T00:00:00.000Z');
    await insertActiveTestRawRow({
      mongo: {
        collection: 'app_registrations',
        doc: {
          _id: new Types.ObjectId(rawId),
          teamId: new Types.ObjectId(member.teamId),
          tmbId: new Types.ObjectId(member.tmbId),
          createdAt: rawTime
        }
      },
      oceanbase: {
        table: 'app_registrations',
        row: {
          _id: rawId,
          team_id: member.teamId,
          tmb_id: member.tmbId,
          created_at: rawTime
        }
      }
    });
    expect(
      await injectRepo(AppRegistrationRepoToken).findById({
        teamId: member.teamId,
        id: rawId
      })
    ).toBeTruthy();
  }, 90_000);

  it('cleans seeded records from the previous test case automatically', async () => {
    expect(leakedAppId).toBeTruthy();
    expect(leakedRawRegistrationId).toBeTruthy();
    expect(
      await injectRepo(AppRepoToken).findActiveById({
        teamId: leakedTeamId,
        id: leakedAppId
      })
    ).toBeNull();
    expect(
      await injectRepo(AppRegistrationRepoToken).findById({
        teamId: leakedTeamId,
        id: leakedRawRegistrationId
      })
    ).toBeNull();
  });
});
