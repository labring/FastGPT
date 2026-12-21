import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { connectionMongo } from '../../../../common/mongo';
import { configureDalRuntime } from '../../../../common/db/dalRuntime';
import { deleteTeamAllSkills } from '../../../../core/ai/skill/delete/processor';
import { completePendingSkillCreation } from '../../../../core/ai/skill/manage/creation';
import { importSkill } from '../../../../core/ai/skill/manage/import';
import * as skillStorage from '../../../../core/ai/skill/package/storage';

describe('agentSkill hybrid mode (OceanBase + fallbackMongo)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('executes deleteTeamAllSkills directly on OceanBase without commit-only timeoutScope error', async () => {
    const teamId = createEntityId();
    const { db, queries } = createMockOceanBaseKysely((query) => {
      if (query.sql.includes('from `agent_skills`')) {
        return { rows: [] };
      }
      return { rows: [], numAffectedRows: 0n };
    });

    const obTxSpy = vi.fn(async ({ execute }) => execute(db));
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    await expect(deleteTeamAllSkills(teamId)).resolves.toBeUndefined();
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(queries.some((q) => q.sql.includes('from `agent_skills`'))).toBe(true);
  });

  it('executes completePendingSkillCreation directly on OceanBase without commit-only timeoutScope error', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const skillId = createEntityId();
    const storageKey = `agent-skills/${teamId}/${skillId}/init.tar.zst`;

    vi.spyOn(skillStorage, 'uploadSkillPackage').mockResolvedValue({ key: storageKey });
    vi.spyOn(skillStorage, 'removeSkillPackageTTL').mockResolvedValue(undefined);

    const { db, queries } = createMockOceanBaseKysely((query) => {
      if (query.sql.includes('from `agent_skills`')) {
        return {
          rows: [
            {
              _id: skillId,
              parent_id: null,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: 'Pending Hybrid Skill',
              description: '',
              avatar: null,
              team_id: teamId,
              tmb_id: tmbId,
              create_time: new Date('2026-06-01T00:00:00Z'),
              update_time: new Date('2026-06-01T00:00:00Z'),
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.creating,
              creation_error: null
            }
          ]
        };
      }
      if (query.sql.includes('from `agent_skill_categories`')) {
        return { rows: [] };
      }
      return { rows: [], numAffectedRows: 1n };
    });

    const obTxSpy = vi.fn(async ({ execute }) => execute(db));
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    await expect(completePendingSkillCreation({ teamId, tmbId, skillId })).resolves.toBeUndefined();
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(queries.some((q) => q.sql.includes('insert into `agent_skills_versions`'))).toBe(true);
    expect(skillStorage.removeSkillPackageTTL).toHaveBeenCalledTimes(1);
  });

  it('executes importSkill directly on OceanBase without commit-only timeoutScope error', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const storageKey = `agent-skills/${teamId}/import.zip`;

    vi.spyOn(skillStorage, 'uploadSkillPackageStream').mockResolvedValue({ key: storageKey });
    vi.spyOn(skillStorage, 'removeSkillPackageTTL').mockResolvedValue(undefined);

    const { db, queries } = createMockOceanBaseKysely((query) => {
      if (query.sql.includes('from `agent_skills`')) {
        return { rows: [] };
      }
      if (query.sql.includes('from `agent_skill_categories`')) {
        return { rows: [] };
      }
      return { rows: [], numAffectedRows: 1n };
    });

    const obTxSpy = vi.fn(async ({ execute }) => execute(db));
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    const skillId = await importSkill({
      skill: {
        name: 'Imported Hybrid Skill',
        description: 'desc',
        category: []
      },
      teamId,
      tmbId,
      packageStream: Readable.from(Buffer.from('zip-bytes'))
    });

    expect(skillId).toMatch(/^[a-f0-9]{24}$/);
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(queries.some((q) => q.sql.includes('insert into `agent_skills`'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('insert into `agent_skills_versions`'))).toBe(true);
    expect(skillStorage.removeSkillPackageTTL).toHaveBeenCalledTimes(1);
  });
});
