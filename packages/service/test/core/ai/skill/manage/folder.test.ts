import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { describe, it, expect, vi } from 'vitest';
import {
  createSkillFolder,
  findSkillAndAllChildren,
  getSkillFolderListScope,
  getSkillFolderPath
} from '@fastgpt/service/core/ai/skill/manage/folder';
import {
  countAgentSkillDocs,
  findAgentSkillById,
  insertAgentSkillDoc,
  updateOneAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { defaultSubtreeMaxDepth } from '@fastgpt/global/common/parentFolder/subtree';

import { connectionMongo, Types } from '@fastgpt/service/common/mongo';

const fixture = () => ({
  teamId: new Types.ObjectId().toHexString(),
  tmbId: new Types.ObjectId().toHexString()
});

describe('createSkillFolder', () => {
  it('scopes the injected parent lookup to the resource team', async () => {
    const local = fixture();
    const foreign = fixture();
    const parent = await createSkillFolder({ ...foreign, name: 'foreign-folder' });
    await expect(
      createSkillFolder({ ...local, name: 'invalid-child', parentId: String(parent._id) })
    ).rejects.toBe(CommonErrEnum.invalidParams);
    expect(await countAgentSkillDocs({ teamId: local.teamId })).toBe(0);
  });

  it('uses the caller transaction when the parent has just been created', async () => {
    const scope = fixture();
    const { mongoSessionRun } = await vi.importActual<
      typeof import('@fastgpt/service/common/mongo/sessionRun')
    >('@fastgpt/service/common/mongo/sessionRun');
    const child = await mongoSessionRun(async (session) => {
      const parent = await createSkillFolder({ ...scope, name: 'parent' }, session);
      const createdChild = await createSkillFolder(
        { ...scope, name: 'child', parentId: String(parent._id) },
        session
      );
      const inTxSubtree = await findSkillAndAllChildren({
        teamId: scope.teamId,
        skillId: String(parent._id),
        session
      });
      expect(inTxSubtree.map((item) => item.name)).toEqual(['parent', 'child']);
      return createdChild;
    });
    expect(await countAgentSkillDocs({ _id: child._id })).toBe(1);
    const committedSubtree = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(child.parentId)
    });
    expect(committedSubtree.map((item) => item.name)).toEqual(['parent', 'child']);
  });

  it('projects only _id when findSkillAndAllChildren receives fields="_id", isolating corrupted descendant avatar/type', async () => {
    const scope = fixture();
    const folder = await createSkillFolder({ ...scope, name: 'id-only-parent' });
    const child = await insertAgentSkillDoc({
      ...scope,
      parentId: folder._id,
      name: 'dirty-avatar-child',
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill
    });

    await connectionMongo.connection
      .db!.collection('agent_skills')
      .updateOne(
        { _id: new Types.ObjectId(String(child._id)) },
        { $set: { avatar: 12345, type: 'legacy_corrupt_type' } }
      );

    const idOnlySubtree = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '_id'
    });
    expect(idOnlySubtree).toEqual([{ _id: String(folder._id) }, { _id: String(child._id) }]);
  });

  it('honors explicit multi-field and exclusion projections in findSkillAndAllChildren', async () => {
    const scope = fixture();
    const folder = await createSkillFolder({ ...scope, name: 'proj-parent' });
    const child = await insertAgentSkillDoc({
      ...scope,
      parentId: folder._id,
      name: 'proj-child',
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill
    });

    await connectionMongo.connection.db!.collection('agent_skills').updateOne(
      { _id: new Types.ObjectId(String(child._id)) },
      {
        $set: {
          name: 12345,
          avatar: 999,
          type: 'legacy_corrupt_type',
          currentRuntimeSkills: [{ name: 42, path: null }]
        }
      }
    );

    const parentProjected = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '_id parentId'
    });
    expect(parentProjected).toEqual([
      { _id: String(folder._id), parentId: null },
      { _id: String(child._id), parentId: String(folder._id) }
    ]);
    expect(Object.keys(parentProjected[0]!).sort()).toEqual(['_id', 'parentId']);
    expect(Object.keys(parentProjected[1]!).sort()).toEqual(['_id', 'parentId']);

    // 不显式写 _id 的正选与 -_id 反选同样符合 Mongo 投影语义
    const implicitIdProjected = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: 'parentId'
    });
    expect(implicitIdProjected).toEqual([
      { _id: String(folder._id), parentId: null },
      { _id: String(child._id), parentId: String(folder._id) }
    ]);

    const withoutIdProjected = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '-_id parentId'
    });
    expect(withoutIdProjected).toEqual([{ parentId: null }, { parentId: String(folder._id) }]);

    // 恢复 child 的 name/avatar/type，保留损坏的 currentRuntimeSkills，验证反选可隔离被排除脏字段
    await connectionMongo.connection.db!.collection('agent_skills').updateOne(
      { _id: new Types.ObjectId(String(child._id)) },
      {
        $set: {
          name: 'proj-child-fixed',
          avatar: '/img/ok.png',
          type: AgentSkillTypeEnum.skill
        }
      }
    );
    const excludedRuntimeSubtree = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '-currentRuntimeSkills'
    });
    expect(excludedRuntimeSubtree).toHaveLength(2);
    expect(excludedRuntimeSubtree[1]?._id).toBe(String(child._id));
    expect(excludedRuntimeSubtree[1]?.parentId).toBe(String(folder._id));
    expect(excludedRuntimeSubtree[1]?.name).toBe('proj-child-fixed');
    expect('currentRuntimeSkills' in excludedRuntimeSubtree[1]!).toBe(false);

    // 显式 `_id` 与反选组合：保留 `_id` 与其余默认字段，仅排除 `currentRuntimeSkills`（隔离损坏缓存）
    const explicitIdExcludedRuntime = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '_id -currentRuntimeSkills'
    });
    expect(explicitIdExcludedRuntime).toHaveLength(2);
    expect(explicitIdExcludedRuntime[0]?._id).toBe(String(folder._id));
    expect(explicitIdExcludedRuntime[1]?._id).toBe(String(child._id));
    expect(explicitIdExcludedRuntime[1]?.parentId).toBe(String(folder._id));
    expect(explicitIdExcludedRuntime[1]?.name).toBe('proj-child-fixed');
    expect('currentRuntimeSkills' in explicitIdExcludedRuntime[1]!).toBe(false);

    // `-_id` 与反选组合：同时排除 `_id` 与指定字段
    const withoutIdExcludedRuntime = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '-_id -currentRuntimeSkills'
    });
    expect(withoutIdExcludedRuntime).toHaveLength(2);
    expect('_id' in withoutIdExcludedRuntime[0]!).toBe(false);
    expect('_id' in withoutIdExcludedRuntime[1]!).toBe(false);
    expect('currentRuntimeSkills' in withoutIdExcludedRuntime[1]!).toBe(false);
    expect(withoutIdExcludedRuntime[1]?.parentId).toBe(String(folder._id));
    expect(withoutIdExcludedRuntime[1]?.name).toBe('proj-child-fixed');

    // 正选附加 `+parentId` / `_id +name` 对齐基线 Mongoose（无 `select: false` 字段时 `+` 不额外带出或切换模式）
    const inclusionWithPlus = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: 'name +parentId'
    });
    expect(inclusionWithPlus).toEqual([
      { _id: String(folder._id), name: 'proj-parent' },
      { _id: String(child._id), name: 'proj-child-fixed' }
    ]);
    expect(Object.keys(inclusionWithPlus[1]!).sort()).toEqual(['_id', 'name']);

    const idOnlyWithPlus = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '_id +name'
    });
    expect(idOnlyWithPlus).toEqual([{ _id: String(folder._id) }, { _id: String(child._id) }]);

    // 恢复 currentRuntimeSkills 后验证 `+name`、`-_id`、`-_id +name`、`_id -_id` 与 `name -name` 边界
    await connectionMongo.connection.db!.collection('agent_skills').updateOne(
      { _id: new Types.ObjectId(String(child._id)) },
      {
        $set: {
          currentRuntimeSkills: []
        }
      }
    );
    const plusNameSubtree = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '+name'
    });
    expect(plusNameSubtree).toHaveLength(2);
    expect(plusNameSubtree[1]).toMatchObject({
      _id: String(child._id),
      parentId: String(folder._id),
      name: 'proj-child-fixed',
      type: AgentSkillTypeEnum.skill,
      currentRuntimeSkills: []
    });

    const minusIdWithPlusSubtree = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '-_id +name'
    });
    expect(minusIdWithPlusSubtree).toHaveLength(2);
    expect('_id' in minusIdWithPlusSubtree[1]!).toBe(false);
    expect(minusIdWithPlusSubtree[1]?.parentId).toBe(String(folder._id));
    expect(minusIdWithPlusSubtree[1]?.name).toBe('proj-child-fixed');

    const overridingMinusIdSubtree = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: '_id -_id'
    });
    expect(overridingMinusIdSubtree).toHaveLength(2);
    expect('_id' in overridingMinusIdSubtree[1]!).toBe(false);
    expect(overridingMinusIdSubtree[1]?.parentId).toBe(String(folder._id));

    const sameFieldOverrideSubtree = await findSkillAndAllChildren({
      teamId: scope.teamId,
      skillId: String(folder._id),
      fields: 'name -name'
    });
    expect(sameFieldOverrideSubtree).toHaveLength(2);
    expect('name' in sameFieldOverrideSubtree[1]!).toBe(false);
    expect(sameFieldOverrideSubtree[1]?._id).toBe(String(child._id));
    expect(sameFieldOverrideSubtree[1]?.parentId).toBe(String(folder._id));

    // 混用非 `_id` 正反选（含 `+field -other` / `+_id -other`）或未知字段名时 fail-closed 报错
    await expect(
      findSkillAndAllChildren({
        teamId: scope.teamId,
        skillId: String(folder._id),
        fields: 'parentId -name'
      })
    ).rejects.toThrow(/mix inclusion and exclusion/);
    await expect(
      findSkillAndAllChildren({
        teamId: scope.teamId,
        skillId: String(folder._id),
        fields: '+name -currentRuntimeSkills'
      })
    ).rejects.toThrow(/mix inclusion and exclusion/);
    await expect(
      findSkillAndAllChildren({
        teamId: scope.teamId,
        skillId: String(folder._id),
        fields: '+_id -currentRuntimeSkills'
      })
    ).rejects.toThrow(/mix inclusion and exclusion/);
    await expect(
      findSkillAndAllChildren({
        teamId: scope.teamId,
        skillId: String(folder._id),
        fields: '_id unknownField'
      })
    ).rejects.toThrow(/Unsupported findSkillAndAllChildren field projection/);
  });

  it('persists inheritPermission and defaults it to true', async () => {
    const scope = fixture();
    const inherited = await createSkillFolder({ ...scope, name: 'inherited-folder' });
    expect(inherited.inheritPermission).toBe(true);
    const independent = await createSkillFolder({
      ...scope,
      name: 'independent-folder',
      inheritPermission: false
    });
    expect(independent.inheritPermission).toBe(false);
    await expect(findAgentSkillById(independent._id)).resolves.toMatchObject({
      inheritPermission: false
    });
  });

  it('rejects leaf parents and enforces the folder creation depth boundary', async () => {
    const scope = fixture();
    const leaf = await insertAgentSkillDoc({
      ...scope,
      name: 'leaf',
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill
    });
    await expect(
      createSkillFolder({ ...scope, name: 'invalid', parentId: String(leaf._id) })
    ).rejects.toBe(CommonErrEnum.invalidParams);
    let parentId: string | null = null;
    for (let i = 0; i < getTestInstanceConfig().resource.maxFolderDepth; i++) {
      const folder = await createSkillFolder({ ...scope, name: `level-${i}`, parentId });
      parentId = String(folder._id);
    }
    await expect(createSkillFolder({ ...scope, name: 'overflow', parentId })).rejects.toBe(
      CommonErrEnum.folderDepthLimit
    );
    expect(await countAgentSkillDocs({ name: { $in: ['invalid', 'overflow'] } })).toBe(0);
  });
});

describe('getSkillFolderPath', () => {
  it('returns parent/current paths in root order and handles missing IDs', async () => {
    const scope = fixture();
    const root = await createSkillFolder({ ...scope, name: 'root' });
    const child = await createSkillFolder({ ...scope, name: 'child', parentId: String(root._id) });
    await expect(
      getSkillFolderPath({ skillId: null, type: 'current', teamId: scope.teamId })
    ).resolves.toEqual([]);
    await expect(
      getSkillFolderPath({
        skillId: new Types.ObjectId().toHexString(),
        type: 'current',
        teamId: scope.teamId
      })
    ).resolves.toEqual([]);
    await expect(
      getSkillFolderPath({ skillId: String(child._id), type: 'parent', teamId: scope.teamId })
    ).resolves.toEqual([{ parentId: String(root._id), parentName: 'root' }]);
    await expect(
      getSkillFolderPath({ skillId: String(child._id), type: 'current', teamId: scope.teamId })
    ).resolves.toEqual([
      { parentId: String(root._id), parentName: 'root' },
      { parentId: String(child._id), parentName: 'child' }
    ]);
  });

  it.each(['self', 'two-node'] as const)('terminates on a %s cycle', async (cycle) => {
    const scope = fixture();
    const a = await createSkillFolder({ ...scope, name: 'A' });
    const b =
      cycle === 'self'
        ? a
        : await createSkillFolder({ ...scope, name: 'B', parentId: String(a._id) });
    await updateOneAgentSkillDoc({ filter: { _id: a._id }, update: { parentId: b._id } });
    const paths = await getSkillFolderPath({
      skillId: String(a._id),
      type: 'current',
      teamId: scope.teamId
    });
    expect(paths.map(({ parentId }) => parentId)).toEqual(
      cycle === 'self' ? [String(a._id)] : [String(b._id), String(a._id)]
    );
  });

  it('caps traversal at the shared guard rather than the creation depth policy', async () => {
    const scope = fixture();
    const ids: string[] = [];
    for (let i = 0; i < defaultSubtreeMaxDepth + 1; i++) {
      const folder = await insertAgentSkillDoc({
        ...scope,
        name: `level-${i}`,
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.folder,
        parentId: ids.at(-1) ?? null
      });
      ids.push(String(folder._id));
    }
    const paths = await getSkillFolderPath({
      skillId: ids.at(-1)!,
      type: 'current',
      teamId: scope.teamId
    });
    expect(paths.map(({ parentId }) => parentId)).toEqual(ids.slice(1));
  });

  it('isolates unprojected legacy dirty fields on target and ancestor folders', async () => {
    const scope = fixture();
    const ancestor = await createSkillFolder({ ...scope, name: 'legacy-ancestor' });
    const target = await insertAgentSkillDoc({
      ...scope,
      parentId: ancestor._id,
      name: 'legacy-target',
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill
    });

    const collection = connectionMongo.connection.db!.collection('agent_skills');
    await collection.updateOne(
      { _id: new Types.ObjectId(String(ancestor._id)) },
      { $set: { avatar: 12345, tmbId: 'legacy-bad-tmb-id', inheritPermission: 'true' } }
    );
    await collection.updateOne(
      { _id: new Types.ObjectId(String(target._id)) },
      { $unset: { source: '' }, $set: { avatar: 12345, tmbId: 'legacy-bad-tmb-id' } }
    );

    await expect(
      getSkillFolderPath({ skillId: String(target._id), type: 'parent', teamId: scope.teamId })
    ).resolves.toEqual([{ parentId: String(ancestor._id), parentName: 'legacy-ancestor' }]);
    await expect(
      getSkillFolderPath({ skillId: String(ancestor._id), type: 'current', teamId: scope.teamId })
    ).resolves.toEqual([{ parentId: String(ancestor._id), parentName: 'legacy-ancestor' }]);
  });
});

describe('getSkillFolderListScope', () => {
  it('retains all personal folders when unprojected tmbId/inheritPermission or avatar contain legacy dirty values', async () => {
    const scope = fixture();
    const root = await createSkillFolder({ ...scope, name: 'root-clean' });
    const dirtyTmb = await createSkillFolder({
      ...scope,
      name: 'child-dirty-tmb',
      parentId: String(root._id)
    });
    const dirtyInherit = await createSkillFolder({
      ...scope,
      name: 'child-dirty-inherit',
      parentId: String(dirtyTmb._id)
    });

    const collection = connectionMongo.connection.db!.collection('agent_skills');
    await collection.updateOne(
      { _id: new Types.ObjectId(String(dirtyTmb._id)) },
      { $set: { tmbId: 'legacy-bad-tmb-id', avatar: 12345 } }
    );
    await collection.updateOne(
      { _id: new Types.ObjectId(String(dirtyInherit._id)) },
      { $set: { inheritPermission: 'true' } }
    );

    const listScope = await getSkillFolderListScope({
      teamId: scope.teamId,
      currentFolderId: null
    });
    expect(listScope.folders).toHaveLength(3);
    expect(listScope.folderIds.sort()).toEqual(
      [String(root._id), String(dirtyTmb._id), String(dirtyInherit._id)].sort()
    );
    expect(listScope.folders.find((item) => item._id === String(dirtyTmb._id))).toMatchObject({
      _id: String(dirtyTmb._id),
      parentId: String(root._id),
      name: 'child-dirty-tmb'
    });
  });
});
