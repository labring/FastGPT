import { CompiledQuery, sql, type Kysely } from 'kysely';
import { mongo, Types, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { AppListSortEnum, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { getDbRuntime } from '../../../../db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  AppCollectionName,
  appMongoCollection,
  type AppMongoDoc
} from '../../../../db/repos/app/mongo/schema';
import {
  APP_ANCESTOR_OCEANBASE_DDL,
  APP_MODEL_ISSUE_OCEANBASE_DDL,
  APP_OCEANBASE_DDL,
  AppAncestorTableName,
  AppModelIssueTableName,
  AppTableName,
  type AppDatabase
} from '../../../../db/repos/app/oceanbase/table';

const backends = createContractBackends({
  mongoCollections: [appMongoCollection],
  oceanBaseTables: [AppTableName, AppAncestorTableName, AppModelIssueTableName],
  oceanBaseDdls: [APP_OCEANBASE_DDL, APP_ANCESTOR_OCEANBASE_DDL, APP_MODEL_ISSUE_OCEANBASE_DDL]
});

describe.each(backends)('AppRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: AppRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(AppRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('creates apps preserving optional avatar/updateTime/createTime/inheritPermission/ancestorIds invariants and nested chatConfig/entryPoints', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const versionId = createEntityId();

    const created = await repo.create({
      data: {
        teamId: teamId.toUpperCase(),
        tmbId,
        name: 'Contract App',
        type: AppTypeEnum.simple,
        version: 'v2',
        pluginData: {
          pluginUniId: 'uni-1'
        },
        templateId: 'tpl-1'
      }
    });

    expect(created.teamId).toBe(teamId);
    expect(created.tmbId).toBe(tmbId);
    expect(created.parentId).toBeNull();
    expect(created.ancestorIds).toBeUndefined();
    expect(created.avatar).toBeUndefined();
    expect(created.intro).toBe('');
    expect(created.deleteTime).toBeNull();

    // raw 存量文档缺省 avatar / updateTime / createTime / inheritPermission 且 chatConfig.entryPoints 为 Array 时，读边界不得捏造默认值
    const rawMinimalId = new Types.ObjectId();
    if (backend.name === 'mongo') {
      await ctx.insertRawRow({
        table: AppCollectionName,
        row: {
          _id: rawMinimalId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          type: AppTypeEnum.workflow,
          name: 'Minimal Legacy App',
          intro: null,
          chatConfig: {
            entryPoints: [{ id: 'ep1', name: 'Entry One' }],
            customField: 'keep-me'
          },
          modules: [{ nodeId: 'n1' }],
          edges: []
        }
      });
    } else {
      await ctx.insertRawRow({
        table: AppTableName,
        row: {
          _id: rawMinimalId.toHexString(),
          team_id: teamId,
          tmb_id: tmbId,
          type: AppTypeEnum.workflow,
          name: 'Minimal Legacy App',
          intro: null,
          intro_is_null: 1,
          chat_config_json: JSON.stringify({
            entryPoints: [{ id: 'ep1', name: 'Entry One' }],
            customField: 'keep-me'
          }),
          modules_json: JSON.stringify([{ nodeId: 'n1' }]),
          edges_json: '[]'
        }
      });
    }

    const loadedMinimal = await repo.findById({ id: rawMinimalId.toHexString().toUpperCase() });
    expect(loadedMinimal).not.toBeNull();
    expect(loadedMinimal?._id).toBe(rawMinimalId.toHexString());
    expect(loadedMinimal?.avatar).toBeUndefined();
    expect(loadedMinimal?.updateTime).toBeUndefined();
    expect(loadedMinimal?.createTime).toBeUndefined();
    expect(loadedMinimal?.inheritPermission).toBeUndefined();
    expect(loadedMinimal?.intro).toBe('');
    expect(loadedMinimal?.chatConfig).toEqual({
      entryPoints: [{ id: 'ep1', name: 'Entry One' }],
      customField: 'keep-me'
    });
    expect(loadedMinimal?.modules).toEqual([{ nodeId: 'n1' }]);

    // 发布指针更新与 partial 更新
    const updatedPointer = await repo.updatePublishedVersionAndNodeVersion({
      id: created._id,
      versionId
    });
    expect(updatedPointer).toBe(true);

    const afterPointer = await repo.findActiveById({ id: created._id, teamId });
    expect(afterPointer?.publishedVersionId).toBe(versionId);
    expect(afterPointer?.pluginData?.nodeVersion).toBe(versionId);

    const prevAvatarRes = await repo.updateMetadataAndReturnPreviousAvatar({
      id: created._id,
      data: {
        name: 'Contract App Renamed',
        avatar: '/avatar/new.png',
        intro: 'updated intro',
        updateTime: new Date('2026-12-01T10:00:00.000Z')
      }
    });
    expect(prevAvatarRes).toEqual({ previousAvatar: undefined });

    const prevAvatarRes2 = await repo.updateMetadataAndReturnPreviousAvatar({
      id: created._id,
      data: {
        name: 'Contract App Renamed Twice',
        updateTime: new Date('2026-12-01T11:00:00.000Z')
      }
    });
    expect(prevAvatarRes2).toEqual({ previousAvatar: '/avatar/new.png' });

    const partialRows = await repo.listPartialByTeamAndIds({
      teamId,
      ids: [created._id],
      fields: ['name', 'avatar', 'type', 'publishedVersionId']
    });
    expect(partialRows).toEqual([
      {
        _id: created._id,
        name: 'Contract App Renamed Twice',
        avatar: '/avatar/new.png',
        type: AppTypeEnum.simple,
        publishedVersionId: versionId
      }
    ]);

    // 显式 intro: null 持久化保留 null（不忽略置空），且窄摘要读取兼容非严格字段脏数据。
    await repo.updateMetadataAndReturnPreviousAvatar({
      id: created._id,
      data: {
        intro: null,
        updateTime: new Date('2026-12-01T11:30:00.000Z')
      }
    });
    expect(await repo.findActivePublishedMetaById({ id: created._id, teamId })).toMatchObject({
      _id: created._id,
      name: 'Contract App Renamed Twice',
      avatar: '/avatar/new.png',
      type: AppTypeEnum.simple,
      publishedVersionId: versionId
    });
    if (backend.name === 'mongo') {
      const dirtyMcpSummaryId = new Types.ObjectId();
      await ctx.insertRawRow({
        table: AppCollectionName,
        row: {
          _id: dirtyMcpSummaryId,
          teamId: 'corrupted-team',
          tmbId: 'corrupted-tmb',
          type: AppTypeEnum.workflowTool,
          name: 'Dirty MCP App',
          intro: null,
          publishedVersionId: new Types.ObjectId(versionId)
        }
      });
      expect(await repo.findFavouriteSummaryById({ id: dirtyMcpSummaryId.toHexString() })).toEqual({
        _id: dirtyMcpSummaryId.toHexString(),
        name: 'Dirty MCP App',
        avatar: undefined,
        intro: ''
      });
      expect(
        await repo.listMcpSummariesByIds({
          ids: [dirtyMcpSummaryId.toHexString()],
          types: [AppTypeEnum.workflowTool]
        })
      ).toEqual([
        {
          _id: dirtyMcpSummaryId.toHexString(),
          name: 'Dirty MCP App',
          intro: '',
          publishedVersionId: versionId
        }
      ]);
    }
  });

  it('supports directory hierarchy, subtree views, moveById, ancestorIds rewrite, and strict corrupted subtree handling', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();

    const rootFolder = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.folder,
        name: 'Root Folder',
        ancestorIds: [],
        inheritPermission: true
      }
    });
    const childFolder = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.folder,
        parentId: rootFolder._id,
        name: 'Child Folder',
        ancestorIds: [rootFolder._id],
        inheritPermission: true
      }
    });
    const leafApp = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.simple,
        parentId: childFolder._id,
        name: 'Leaf App',
        inheritPermission: true
      }
    });
    const targetFolder = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.folder,
        name: 'Target Folder',
        ancestorIds: []
      }
    });

    expect(
      await repo.findFolderStructureNode({
        id: rootFolder._id,
        teamId,
        activeOnly: true,
        folderTypes: [AppTypeEnum.folder]
      })
    ).toEqual({
      _id: rootFolder._id,
      parentId: null,
      type: AppTypeEnum.folder
    });
    expect(
      await repo.findFolderPathNode({
        id: childFolder._id,
        teamId,
        type: AppTypeEnum.folder
      })
    ).toEqual({
      _id: childFolder._id,
      name: 'Child Folder',
      parentId: rootFolder._id
    });

    const descendants = await repo.listDescendantFolderIdsByAncestor({
      teamId,
      type: AppTypeEnum.folder,
      ancestorId: rootFolder._id
    });
    expect(descendants).toEqual([childFolder._id]);

    expect(
      await repo.existsActiveInFoldersByIds({
        teamId,
        ids: [leafApp._id],
        parentIds: [childFolder._id]
      })
    ).toBe(true);
    expect(
      await repo.existsActiveInFoldersByIds({
        teamId: otherTeamId,
        ids: [leafApp._id],
        parentIds: [childFolder._id]
      })
    ).toBe(false);

    // 移动并批量重写 ancestorIds
    const moved = await repo.moveById({
      id: childFolder._id,
      parentId: targetFolder._id,
      ancestorIds: [targetFolder._id],
      inheritPermission: false,
      updateTime: new Date('2026-12-01T12:00:00.000Z')
    });
    expect(moved).toBe(true);
    await repo.bulkUpdateFolderAncestorIds({
      teamId,
      type: AppTypeEnum.folder,
      updates: [{ id: childFolder._id, ancestorIds: [targetFolder._id, rootFolder._id] }]
    });
    const reloadedChild = await repo.findActiveFolderScopeNodeById({
      id: childFolder._id,
      teamId,
      types: [AppTypeEnum.folder]
    });
    expect(reloadedChild).toEqual({
      _id: childFolder._id,
      parentId: targetFolder._id,
      type: AppTypeEnum.folder,
      ancestorIds: [targetFolder._id, rootFolder._id]
    });

    // Subtree reads（严格模式）：正常树读取 + 缺失 tmbId / 未知 type 容错 + 坏行不得静默丢失
    expect(await repo.findSubtreeNodeById({ id: targetFolder._id, view: 'owner' })).toEqual({
      _id: targetFolder._id,
      tmbId
    });
    expect(
      await repo.listSubtreeNodesByParent({ teamId, parentId: targetFolder._id, view: 'owner' })
    ).toEqual([{ _id: childFolder._id, tmbId }]);
    if (backend.name === 'mongo') {
      const legacyUnknownChildId = new Types.ObjectId();
      const legacyDeletedStringChildId = new Types.ObjectId();
      await ctx.insertRawRow({
        table: AppCollectionName,
        row: {
          _id: legacyUnknownChildId,
          teamId: new Types.ObjectId(teamId),
          parentId: new Types.ObjectId(targetFolder._id),
          type: 'legacy-app-type',
          name: 'Legacy Unknown Child',
          deleteTime: null
        }
      });
      await ctx.insertRawRow({
        table: AppCollectionName,
        row: {
          _id: legacyDeletedStringChildId,
          teamId: new Types.ObjectId(teamId),
          parentId: new Types.ObjectId(targetFolder._id),
          type: AppTypeEnum.simple,
          name: 'Legacy String DeleteTime Child',
          deleteTime: '2026-01-01T00:00:00.000Z'
        }
      });
      expect(
        await repo.listSubtreeNodesByParent({
          teamId,
          parentId: targetFolder._id,
          view: 'referenceSource'
        })
      ).toEqual([
        { _id: childFolder._id, type: AppTypeEnum.folder, deleted: false },
        { _id: legacyUnknownChildId.toHexString(), type: UNKNOWN_ENUM_VALUE, deleted: false },
        { _id: legacyDeletedStringChildId.toHexString(), type: AppTypeEnum.simple, deleted: true }
      ]);
      expect(
        await repo.listSubtreeNodesByParent({
          teamId,
          parentId: targetFolder._id,
          view: 'owner'
        })
      ).toEqual([
        { _id: childFolder._id, tmbId },
        { _id: legacyUnknownChildId.toHexString(), tmbId: undefined },
        { _id: legacyDeletedStringChildId.toHexString(), tmbId: undefined }
      ]);
      expect(
        await repo.listFolderStructureChildren({ teamId, parentId: targetFolder._id })
      ).toEqual([
        { _id: childFolder._id, parentId: targetFolder._id, type: AppTypeEnum.folder },
        {
          _id: legacyUnknownChildId.toHexString(),
          parentId: targetFolder._id,
          type: UNKNOWN_ENUM_VALUE
        },
        {
          _id: legacyDeletedStringChildId.toHexString(),
          parentId: targetFolder._id,
          type: AppTypeEnum.simple
        }
      ]);
      expect(
        await repo.listTreeLinksForFilter({
          filter: { teamId, excludeHidden: true }
        })
      ).toContainEqual({
        _id: legacyUnknownChildId.toHexString(),
        parentId: targetFolder._id,
        type: UNKNOWN_ENUM_VALUE
      });

      await ctx.insertRawRow({
        table: AppCollectionName,
        row: {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(teamId),
          parentId: new Types.ObjectId(targetFolder._id),
          inheritPermission: 'not-a-bool',
          name: 'Corrupted Child InheritPermission',
          type: AppTypeEnum.simple,
          deleteTime: null
        }
      });
      await expect(
        repo.listDirectTreeChildren({ teamId, parentIds: [targetFolder._id] })
      ).rejects.toBeInstanceOf(DbRecordCorruptedError);
    } else {
      const legacyUnknownChildId = createEntityId();
      await ctx.insertRawRow({
        table: AppTableName,
        row: {
          _id: legacyUnknownChildId,
          team_id: teamId,
          tmb_id: tmbId,
          parent_id: targetFolder._id,
          type: 'legacy-app-type',
          name: 'Legacy Unknown Child',
          delete_time: null
        }
      });
      expect(
        await repo.listSubtreeNodesByParent({
          teamId,
          parentId: targetFolder._id,
          view: 'referenceSource'
        })
      ).toEqual([
        { _id: childFolder._id, type: AppTypeEnum.folder, deleted: false },
        { _id: legacyUnknownChildId, type: UNKNOWN_ENUM_VALUE, deleted: false }
      ]);
      expect(
        await repo.listSubtreeNodesByParent({
          teamId,
          parentId: targetFolder._id,
          view: 'owner'
        })
      ).toEqual([
        { _id: childFolder._id, tmbId },
        { _id: legacyUnknownChildId, tmbId }
      ]);
      expect(
        await repo.listFolderStructureChildren({
          teamId,
          parentId: targetFolder._id
        })
      ).toEqual([
        { _id: childFolder._id, parentId: targetFolder._id, type: AppTypeEnum.folder },
        { _id: legacyUnknownChildId, parentId: targetFolder._id, type: UNKNOWN_ENUM_VALUE }
      ]);
      expect(
        await repo.listTreeLinksForFilter({
          filter: { teamId, excludeHidden: true }
        })
      ).toContainEqual({
        _id: legacyUnknownChildId,
        parentId: targetFolder._id,
        type: UNKNOWN_ENUM_VALUE
      });
    }
  });

  it('enforces 3-state parentScope, unlimited findList, pinnedFirst ordering, regex search escaping, and tolerant list/audit reads', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const tmbId2 = createEntityId();
    const folder = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.folder,
        name: 'Folder [Alpha]'
      }
    });
    const rootPinnedEarly = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.simple,
        name: 'Pinned Older',
        intro: 'with C++ regex?'
      }
    });
    const rootPinnedLater = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.workflow,
        name: 'Pinned Newer'
      }
    });
    const childApp = await repo.create({
      data: {
        teamId,
        tmbId: tmbId2,
        type: AppTypeEnum.simple,
        parentId: folder._id,
        name: 'Child Unpinned'
      }
    });
    const hiddenApp = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.hidden,
        name: 'Home Hidden App'
      }
    });

    await repo.touchUpdateTimeById({
      id: folder._id,
      updateTime: new Date('2026-12-01T01:00:00.000Z')
    });
    await repo.touchUpdateTimeById({
      id: rootPinnedEarly._id,
      updateTime: new Date('2026-12-01T02:00:00.000Z')
    });
    await repo.touchUpdateTimeById({
      id: rootPinnedLater._id,
      updateTime: new Date('2026-12-01T03:00:00.000Z')
    });

    // 置顶幂等性：重复置顶不得覆盖 pinnedAt
    const firstPinTime = new Date('2026-12-01T05:00:00.000Z');
    await repo.updatePin({
      teamId,
      appId: rootPinnedEarly._id,
      isPinned: true,
      pinnedAt: firstPinTime
    });
    await repo.updatePin({
      teamId,
      appId: rootPinnedEarly._id,
      isPinned: true,
      pinnedAt: new Date('2026-12-01T09:00:00.000Z')
    });
    await repo.updatePin({
      teamId,
      appId: rootPinnedLater._id,
      isPinned: true,
      pinnedAt: new Date('2026-12-01T06:00:00.000Z')
    });

    const afterPin = await repo.findById({ id: rootPinnedEarly._id });
    expect(afterPin?.pinnedAt).toEqual(firstPinTime);

    // parentScope = rootOnly + pinnedFirst（默认按 isPinned ? pinnedAt : updateTime 倒序）
    const rootPage = await repo.findListPage({
      filter: {
        teamId,
        excludeHidden: true,
        parentScope: { kind: 'rootOnly' }
      },
      pinnedFirst: true,
      includePinnedFields: true,
      offset: 0,
      limit: 10
    });
    expect(rootPage.total).toBe(3);
    expect(rootPage.list.map((item) => item._id)).toEqual([
      rootPinnedLater._id,
      rootPinnedEarly._id,
      folder._id
    ]);

    // pinnedFirst 越界页仍保留真实 total
    const outOfRangePinnedPage = await repo.findListPage({
      filter: {
        teamId,
        excludeHidden: true,
        parentScope: { kind: 'rootOnly' }
      },
      pinnedFirst: true,
      offset: 10,
      limit: 5
    });
    expect(outOfRangePinnedPage).toEqual({ list: [], total: 3 });

    // 重复 filter.types（2,100 项）须双引擎等价返回（OceanBase 侧去重并计入总绑定参数预算）
    const duplicatedTypesPage = await repo.findListPage({
      filter: {
        teamId,
        types: Array.from({ length: 2_100 }, () => AppTypeEnum.simple)
      },
      pinnedFirst: true,
      offset: 0,
      limit: 10
    });
    expect(duplicatedTypesPage.total).toBe(2);
    expect(duplicatedTypesPage.list.map((item) => item._id).sort()).toEqual(
      [rootPinnedEarly._id, childApp._id].sort()
    );

    // listFavouriteSummariesByTeamAndIds 1:1 对齐 origin/main Mongo `{ name: { $regex: nameSearch, $options: 'i' } }` 语义
    const dotLiteralApp = await repo.create({
      data: { teamId, tmbId, type: AppTypeEnum.simple, name: 'a.b' }
    });
    const dotWildcardHitApp = await repo.create({
      data: { teamId, tmbId, type: AppTypeEnum.simple, name: 'axb' }
    });
    const plusLiteralApp = await repo.create({
      data: { teamId, tmbId, type: AppTypeEnum.simple, name: 'C++ Tool' }
    });
    const favRegexHits = await repo.listFavouriteSummariesByTeamAndIds({
      teamId,
      ids: [dotLiteralApp._id, dotWildcardHitApp._id, plusLiteralApp._id],
      nameSearch: 'a.b'
    });
    expect(favRegexHits.map((item) => item._id).sort()).toEqual(
      [dotLiteralApp._id, dotWildcardHitApp._id].sort()
    );
    const favEscapedPlusHits = await repo.listFavouriteSummariesByTeamAndIds({
      teamId,
      ids: [dotLiteralApp._id, dotWildcardHitApp._id, plusLiteralApp._id],
      nameSearch: 'c\\+\\+'
    });
    expect(favEscapedPlusHits.map((item) => item._id)).toEqual([plusLiteralApp._id]);
    await repo.deleteById({ id: dotLiteralApp._id });
    await repo.deleteById({ id: dotWildcardHitApp._id });
    await repo.deleteById({ id: plusLiteralApp._id });

    // singleParent 只返回子应用
    const singleParentList = await repo.findList({
      filter: {
        teamId,
        excludeHidden: true,
        parentScope: { kind: 'singleParent', parentId: folder._id }
      }
    });
    expect(singleParentList.map((item) => item._id)).toEqual([childApp._id]);

    const sortAscList = await repo.findList({
      filter: {
        teamId,
        excludeHidden: true,
        parentScope: { kind: 'singleParent', parentId: folder._id }
      },
      sort: AppListSortEnum.createTimeAsc
    });
    expect(sortAscList[0]._id).toBe(childApp._id);

    // 转义正则元字符 searchKey
    const regexHits = await repo.findList({
      filter: {
        teamId,
        excludeHidden: true,
        searchKey: 'C++ regex?'
      }
    });
    expect(regexHits.map((item) => item._id)).toEqual([rootPinnedEarly._id]);

    // limit=undefined 时 findList 全量返回（不走 100 截断）
    const bulkIds = await Promise.all(
      Array.from({ length: 105 }, (_, idx) =>
        repo.create({
          data: {
            teamId,
            tmbId,
            type: AppTypeEnum.simple,
            name: `Bulk App ${idx}`,
            parentId: folder._id
          }
        })
      )
    );
    expect(bulkIds).toHaveLength(105);
    const fullFolderList = await repo.findList({
      filter: {
        teamId,
        excludeHidden: true,
        parentScope: { kind: 'singleParent', parentId: folder._id }
      }
    });
    expect(fullFolderList).toHaveLength(106);

    // 取消置顶应保留原有 updateTime（不刷新），并清除 pinnedAt
    await repo.updatePin({ teamId, appId: rootPinnedEarly._id, isPinned: false });
    const afterUnpin = await repo.findById({ id: rootPinnedEarly._id });
    expect(afterUnpin?.isPinned).toBe(false);
    expect(afterUnpin?.pinnedAt).toBeUndefined();
    expect(afterUnpin?.updateTime).toEqual(new Date('2026-12-01T02:00:00.000Z'));

    // hidden 应用只在显式允许或 findHiddenIdByTeam 时可见
    expect(await repo.findHiddenIdByTeam({ teamId })).toBe(hiddenApp._id);
    expect(rootPage.list.some((item) => item._id === hiddenApp._id)).toBe(false);

    // 审计及名称+删除态窄视图在存在未知类型/非 Date 删除标记时容错降级
    if (backend.name === 'mongo') {
      const unknownTypeId = new Types.ObjectId();
      const legacyAuditStringDeleteId = new Types.ObjectId();
      await ctx.insertRawRow({
        table: AppCollectionName,
        row: {
          _id: unknownTypeId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          type: 'future_app_type',
          name: 'Future App',
          deleteTime: null
        }
      });
      await ctx.insertRawRow({
        table: AppCollectionName,
        row: {
          _id: legacyAuditStringDeleteId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          type: AppTypeEnum.simple,
          name: 'Legacy String Deleted Audit',
          deleteTime: '2026-01-01T00:00:00.000Z'
        }
      });
      const auditRows = await repo.listAuditSummariesByIds({
        teamId,
        ids: [
          unknownTypeId.toHexString(),
          legacyAuditStringDeleteId.toHexString(),
          rootPinnedLater._id
        ]
      });
      expect(auditRows.find((r) => r._id === unknownTypeId.toHexString())).toMatchObject({
        _id: unknownTypeId.toHexString(),
        name: 'Future App',
        deleted: false
      });
      expect(
        auditRows.find((r) => r._id === legacyAuditStringDeleteId.toHexString())
      ).toMatchObject({
        _id: legacyAuditStringDeleteId.toHexString(),
        name: 'Legacy String Deleted Audit',
        deleted: true
      });
      expect(
        await repo.listNameAndDeletedByIds({
          ids: [unknownTypeId.toHexString(), legacyAuditStringDeleteId.toHexString()]
        })
      ).toEqual([
        { _id: unknownTypeId.toHexString(), name: 'Future App', deleted: false },
        {
          _id: legacyAuditStringDeleteId.toHexString(),
          name: 'Legacy String Deleted Audit',
          deleted: true
        }
      ]);

      // 未知 app.type 在列表读边界安全降级为 unknown 保留可读字段，但在鉴权/写/执行主读边界 fail-closed。
      const pageWithUnknown = await repo.findListPage({
        filter: {
          teamId,
          appIds: [unknownTypeId.toHexString(), rootPinnedLater._id]
        },
        offset: 0,
        limit: 10
      });
      expect(pageWithUnknown.total).toBe(2);
      expect(
        pageWithUnknown.list.find((item) => item._id === unknownTypeId.toHexString())
      ).toMatchObject({
        _id: unknownTypeId.toHexString(),
        name: 'Future App',
        type: UNKNOWN_ENUM_VALUE
      });
      await expect(repo.findActiveById({ id: unknownTypeId.toHexString() })).rejects.toBeInstanceOf(
        DbRecordCorruptedError
      );
    } else {
      const unknownTypeId = createEntityId();
      await ctx.insertRawRow({
        table: AppTableName,
        row: {
          _id: unknownTypeId,
          team_id: teamId,
          tmb_id: tmbId,
          type: 'future_app_type',
          name: 'Future App',
          delete_time: null
        }
      });
      const auditRows = await repo.listAuditSummariesByIds({
        teamId,
        ids: [unknownTypeId, rootPinnedLater._id]
      });
      expect(auditRows.find((r) => r._id === unknownTypeId)).toMatchObject({
        _id: unknownTypeId,
        name: 'Future App',
        deleted: false
      });
      const pageWithUnknown = await repo.findListPage({
        filter: { teamId, appIds: [unknownTypeId, rootPinnedLater._id] },
        offset: 0,
        limit: 10
      });
      expect(pageWithUnknown.total).toBe(2);
      expect(pageWithUnknown.list.find((item) => item._id === unknownTypeId)).toMatchObject({
        _id: unknownTypeId,
        name: 'Future App',
        type: UNKNOWN_ENUM_VALUE
      });
      await expect(repo.findActiveById({ id: unknownTypeId })).rejects.toBeInstanceOf(
        DbRecordCorruptedError
      );
    }
  });

  it('handles published pointer CAS, scheduled trigger raw config CAS, pin/favourite/quick/transfer/delete mutations, and oversized chunked reads', async () => {
    const teamId = createEntityId();
    const owner1 = createEntityId();
    const owner2 = createEntityId();
    const v1 = createEntityId();
    const v2 = createEntityId();
    const v3 = createEntityId();

    const app = await repo.create({
      data: {
        teamId,
        tmbId: owner1,
        type: AppTypeEnum.workflowTool,
        name: 'CAS App',
        inheritPermission: true
      }
    });
    await repo.updatePublishedVersionAndNodeVersion({ id: app._id, versionId: v1 });

    // CAS mismatch 必须返回 false
    expect(
      await repo.casUpdatePublishedVersionPointer({
        teamId,
        appId: app._id,
        expectedVersionId: v2,
        newVersionId: v3,
        updateTime: new Date()
      })
    ).toBe(false);
    expect(
      await repo.casUpdatePublishedVersionPointer({
        teamId,
        appId: app._id,
        expectedVersionId: v1,
        newVersionId: v2,
        updateTime: new Date('2026-12-01T13:00:00.000Z')
      })
    ).toBe(true);
    expect(
      await repo.casTouchUpdateTimeForPublishedVersion({
        teamId,
        appId: app._id,
        expectedVersionId: v2,
        nextUpdateTime: new Date('2026-12-01T14:00:00.000Z')
      })
    ).toBe(true);
    expect(
      await repo.repairOrTouchPublishedVersion({
        appId: app._id,
        expectedPublishedVersionId: v2,
        updateTime: new Date('2026-12-01T15:00:00.000Z')
      })
    ).toBe(true);

    // 缺失 publishedVersionId 时 repairOrTouchPublishedVersion 支持补齐指针
    const unlinkedApp = await repo.create({
      data: { teamId, tmbId: owner1, type: AppTypeEnum.mcpToolSet, name: 'Unlinked Toolset' }
    });
    expect(
      await repo.repairOrTouchPublishedVersion({
        appId: unlinkedApp._id,
        repairPublishedVersionId: v3,
        updateTime: new Date('2026-12-01T16:00:00.000Z')
      })
    ).toBe(true);
    expect(await repo.findPublishedPointerById({ id: unlinkedApp._id })).toEqual({
      _id: unlinkedApp._id,
      publishedVersionId: v3
    });

    // scheduledTrigger 原始配置保留（如数值 timezone）+ CAS 回写/摘除
    const badScheduleId = new Types.ObjectId();
    const dueTime = new Date('2026-12-01T00:00:00.000Z');
    if (backend.name === 'mongo') {
      await ctx.insertRawRow({
        table: AppCollectionName,
        row: {
          _id: badScheduleId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(owner1),
          type: AppTypeEnum.workflow,
          name: 'Bad Cron App',
          publishedVersionId: new Types.ObjectId(v1),
          scheduledTriggerConfig: {
            cronString: '0 * * * *',
            timezone: 123,
            defaultPrompt: 'hi'
          },
          scheduledTriggerNextTime: dueTime,
          deleteTime: null
        }
      });
    } else {
      await ctx.insertRawRow({
        table: AppTableName,
        row: {
          _id: badScheduleId.toHexString(),
          team_id: teamId,
          tmb_id: owner1,
          type: AppTypeEnum.workflow,
          name: 'Bad Cron App',
          published_version_id: v1,
          scheduled_trigger_config_json: JSON.stringify({
            cronString: '0 * * * *',
            timezone: 123,
            defaultPrompt: 'hi'
          }),
          scheduled_trigger_next_time: dueTime,
          delete_time: null
        }
      });
    }

    const dueList = await repo.listDueScheduledTriggers({
      now: new Date('2026-12-02T00:00:00.000Z')
    });
    const dueBad = dueList.find((item) => item._id === badScheduleId.toHexString());
    expect(dueBad?.scheduledTriggerConfig).toEqual({
      cronString: '0 * * * *',
      timezone: 123,
      defaultPrompt: 'hi'
    });
    expect(
      await repo.updateScheduledTriggerNextTime({
        appId: badScheduleId.toHexString(),
        expectedPublishedVersionId: v1,
        expectedNextTime: dueTime,
        nextTime: null
      })
    ).toBe(true);
    const dueAfterUnset = await repo.listDueScheduledTriggers({
      now: new Date('2026-12-02T00:00:00.000Z')
    });
    expect(dueAfterUnset.some((item) => item._id === badScheduleId.toHexString())).toBe(false);

    // favourite & quick & owner transfer & soft delete / hard delete
    expect(await repo.setFavouriteFlagByIds({ teamId, appIds: [app._id], favourite: true })).toBe(
      1
    );
    expect((await repo.findById({ id: app._id }))?.favourite).toBe(true);
    expect(await repo.setFavouriteFlagByIds({ teamId, appIds: [app._id], favourite: null })).toBe(
      1
    );
    expect((await repo.findById({ id: app._id }))?.favourite).toBeUndefined();

    await repo.syncQuickFlags({ teamId, removeIds: [], addIds: [app._id] });
    expect((await repo.findById({ id: app._id }))?.quick).toBe(true);
    await repo.syncQuickFlags({ teamId, removeIds: [app._id], addIds: [] });
    expect((await repo.findById({ id: app._id }))?.quick).toBe(false);

    expect(
      await repo.transferOwnerAndBreakInheritById({
        id: app._id,
        teamId,
        fromTmbId: owner1,
        toTmbId: owner2
      })
    ).toBe(true);
    const afterTransfer = await repo.findById({ id: app._id });
    expect(afterTransfer?.tmbId).toBe(owner2);
    expect(afterTransfer?.inheritPermission).toBe(false);

    // > MAX_MONGO_INSERT_CHUNK_SIZE 的分片读取
    const tailApp = await repo.create({
      data: { teamId, tmbId: owner2, type: AppTypeEnum.simple, name: 'Tail Chunk App' }
    });
    const oversizedIds = [
      app._id,
      ...Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE }, () => createEntityId()),
      tailApp._id
    ];
    const activeChunkIds = await repo.findActiveIdsByTeamAndIds({ teamId, ids: oversizedIds });
    expect(activeChunkIds.sort()).toEqual([app._id, tailApp._id].sort());

    const deleteTime = new Date('2026-12-03T00:00:00.000Z');
    expect(await repo.markDeleted({ teamId, appIds: [app._id], deleteTime })).toBe(1);
    expect(await repo.existsDeletedById({ id: app._id })).toBe(true);
    expect(await repo.listDeletedIdsByIds({ teamId, ids: [app._id, tailApp._id] })).toEqual([
      app._id
    ]);
    expect(await repo.deleteById({ id: app._id })).toBe(true);
    expect(await repo.findById({ id: app._id })).toBeNull();
  });

  it('streams published version IDs via covered index scan, supports pointer pagination, and closes cursor on early abort', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const versionIds = [createEntityId(), createEntityId(), createEntityId()];

    const apps = await Promise.all(
      versionIds.map(async (versionId, index) => {
        const created = await repo.create({
          data: {
            teamId,
            tmbId,
            type: AppTypeEnum.workflow,
            name: `Published ${index}`
          }
        });
        await repo.updatePublishedVersionAndNodeVersion({ id: created._id, versionId });
        return created;
      })
    );

    const streamed: string[] = [];
    for await (const versionId of repo.iterateTeamPublishedVersionIds({ teamId })) {
      streamed.push(versionId);
    }
    expect(streamed.sort()).toEqual([...versionIds].sort());

    // 提前中断遍历应正常释放游标而不抛错
    const firstOnly: string[] = [];
    for await (const versionId of repo.iterateTeamPublishedVersionIds({ teamId })) {
      firstOnly.push(versionId);
      break;
    }
    expect(firstOnly).toHaveLength(1);

    const page1 = await repo.findTeamPublishedAppPointerPage({ teamId, limit: 2 });
    expect(page1).toHaveLength(2);
    const page2 = await repo.findTeamPublishedAppPointerPage({
      teamId,
      afterAppId: page1[1]._id,
      limit: 2
    });
    expect(page2).toHaveLength(1);
    expect([...page1, ...page2].map((item) => item._id).sort()).toEqual(
      apps.map((a) => a._id).sort()
    );
  });

  it('preserves null updateTime, 3-state intro, raw system-tool whitespace search, and narrow tolerant control views', async () => {
    if (backend.name !== 'mongo') {
      const teamId = createEntityId();
      const ownerId = createEntityId();
      const versionId = createEntityId();
      const nullUpdateTimeId = createEntityId();
      const omittedUpdateTimeId = createEntityId();
      await ctx.insertRawRow({
        table: AppTableName,
        row: {
          _id: nullUpdateTimeId,
          team_id: teamId,
          tmb_id: ownerId,
          type: AppTypeEnum.simple,
          name: 'Null UpdateTime App',
          intro: null,
          intro_is_null: 1,
          published_version_id: versionId,
          update_time: null,
          update_time_is_null: 1,
          delete_time: null
        }
      });
      await ctx.insertRawRow({
        table: AppTableName,
        row: {
          _id: omittedUpdateTimeId,
          team_id: teamId,
          tmb_id: ownerId,
          type: AppTypeEnum.simple,
          name: 'Omitted UpdateTime And Intro App',
          intro: null,
          intro_is_null: 0,
          update_time: null,
          update_time_is_null: 0,
          delete_time: null
        }
      });
      expect((await repo.findById({ id: nullUpdateTimeId }))?.updateTime).toBeNull();
      expect((await repo.findById({ id: omittedUpdateTimeId }))?.updateTime).toBeUndefined();
      const listRows = await repo.findList({ filter: { teamId } });
      expect(listRows.find((r) => r._id === nullUpdateTimeId)?.updateTime).toBeNull();
      expect(
        Object.prototype.hasOwnProperty.call(
          listRows.find((r) => r._id === omittedUpdateTimeId),
          'updateTime'
        )
      ).toBe(false);

      const createdNullIntro = await repo.create({
        data: {
          teamId,
          tmbId: ownerId,
          name: 'Folder Null Intro',
          type: AppTypeEnum.folder,
          intro: null
        }
      });
      const createdDefaultIntro = await repo.create({
        data: { teamId, tmbId: ownerId, name: 'Folder Default Intro', type: AppTypeEnum.folder }
      });
      const adminPage = await repo.findAdminSearchPage({ teamId, offset: 0, limit: 20 });
      expect(adminPage.list.find((item) => item._id === createdNullIntro._id)?.intro).toBeNull();
      expect(adminPage.list.find((item) => item._id === createdDefaultIntro._id)?.intro).toBe('');
      expect(
        Object.prototype.hasOwnProperty.call(
          adminPage.list.find((item) => item._id === omittedUpdateTimeId),
          'intro'
        )
      ).toBe(false);

      const spaceTool = await repo.create({
        data: { teamId, tmbId: ownerId, name: 'Alpha Beta', type: AppTypeEnum.workflowTool }
      });
      await repo.create({
        data: { teamId, tmbId: ownerId, name: 'Other', type: AppTypeEnum.workflowTool }
      });
      const spaceHits = await repo.listSystemWorkflowTools({ searchKey: ' ', limit: 20 });
      expect(spaceHits.map((item) => item._id)).toEqual([spaceTool._id]);
      return;
    }
    const teamId = createEntityId();
    const ownerId = createEntityId();
    const versionId = createEntityId();

    // 1. updateTime: null vs 缺失语义在详情/列表/发布反查视图中原样保留
    const nullUpdateTimeId = new Types.ObjectId();
    const omittedUpdateTimeId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: AppCollectionName,
      row: {
        _id: nullUpdateTimeId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(ownerId),
        type: AppTypeEnum.simple,
        name: 'Null UpdateTime App',
        intro: null,
        publishedVersionId: new Types.ObjectId(versionId),
        updateTime: null,
        deleteTime: null
      }
    });
    await ctx.insertRawRow({
      table: AppCollectionName,
      row: {
        _id: omittedUpdateTimeId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(ownerId),
        type: AppTypeEnum.simple,
        name: 'Omitted UpdateTime And Intro App',
        deleteTime: null
      }
    });

    const foundById = await repo.findById({ id: nullUpdateTimeId.toHexString() });
    const foundActive = await repo.findActiveById({ id: nullUpdateTimeId.toHexString(), teamId });
    expect(foundById?.updateTime).toBeNull();
    expect(foundActive?.updateTime).toBeNull();
    expect(
      (await repo.findById({ id: omittedUpdateTimeId.toHexString() }))?.updateTime
    ).toBeUndefined();

    const listRows = await repo.findList({ filter: { teamId } });
    const pageRows = await repo.findListPage({ filter: { teamId }, offset: 0, limit: 10 });
    const byIdsRows = await repo.listListItemsByIds({
      teamId,
      ids: [nullUpdateTimeId.toHexString(), omittedUpdateTimeId.toHexString()]
    });
    const publishedRows = await repo.listPublishedAppsByTeam({ teamId });
    for (const rows of [listRows, pageRows.list, byIdsRows, publishedRows]) {
      const nullRow = rows.find((item) => item._id === nullUpdateTimeId.toHexString());
      expect(nullRow).toBeDefined();
      expect(nullRow?.updateTime).toBeNull();
    }
    const omittedListRow = byIdsRows.find((item) => item._id === omittedUpdateTimeId.toHexString());
    expect(omittedListRow).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(omittedListRow, 'updateTime')).toBe(false);

    // 2. findActivePublishedLockById 隔离 name/type 等未消费字段，并将非 Date updateTime 归约为 undefined 供调用方回退并 CAS 写回 Date
    const namelessPublishedId = new Types.ObjectId();
    const stringDatePublishedId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: AppCollectionName,
      row: {
        _id: namelessPublishedId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(ownerId),
        type: 'legacy-app-type',
        publishedVersionId: new Types.ObjectId(versionId),
        updateTime: null,
        deleteTime: null
      }
    });
    await ctx.insertRawRow({
      table: AppCollectionName,
      row: {
        _id: stringDatePublishedId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(ownerId),
        type: AppTypeEnum.simple,
        name: 'String UpdateTime App',
        publishedVersionId: new Types.ObjectId(versionId),
        updateTime: '2026-01-01T00:00:00.000Z',
        modelIssues: [{ modelId: versionId, status: 'disabled' }],
        deleteTime: null
      }
    });
    expect(
      await repo.findActivePublishedLockById({
        id: namelessPublishedId.toHexString(),
        teamId
      })
    ).toEqual({
      _id: namelessPublishedId.toHexString(),
      publishedVersionId: versionId,
      updateTime: undefined
    });
    expect(
      await repo.findActivePublishedLockById({
        id: stringDatePublishedId.toHexString(),
        teamId
      })
    ).toEqual({
      _id: stringDatePublishedId.toHexString(),
      publishedVersionId: versionId,
      updateTime: undefined
    });
    expect(await repo.findModelIssueScanPage({ teamId: '', limit: 10 })).toEqual([]);
    // 1:1 对齐 origin/main Mongo `.limit(0)` 表示不限行数语义（含/不含 existingModelIds）
    const allScanRows = await repo.findModelIssueScanPage({ teamId, limit: 100 });
    expect(allScanRows.length).toBeGreaterThanOrEqual(1);
    expect(await repo.findModelIssueScanPage({ teamId, limit: 0 })).toEqual(allScanRows);
    const allModelIssueRows = await repo.findModelIssueScanPage({
      teamId,
      existingModelIds: ['m1'],
      limit: 100
    });
    expect(
      await repo.findModelIssueScanPage({ teamId, existingModelIds: ['m1'], limit: 0 })
    ).toEqual(allModelIssueRows);
    expect(await repo.findModelIssueScanPage({ teamId, limit: 1 })).toHaveLength(1);
    expect(await repo.listModelIssueCandidates({ teamId, category: 'agent' })).toEqual([
      expect.objectContaining({
        _id: stringDatePublishedId.toHexString(),
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      })
    ]);
    const healedTime = new Date('2026-12-03T00:00:00.000Z');
    expect(
      await repo.casTouchUpdateTimeForPublishedVersion({
        teamId,
        appId: stringDatePublishedId.toHexString(),
        expectedVersionId: versionId,
        nextUpdateTime: healedTime
      })
    ).toBe(true);
    expect((await repo.findById({ id: stringDatePublishedId.toHexString() }))?.updateTime).toEqual(
      healedTime
    );

    // 3. deleteCleanup 子树视图隔离未知 type、缺失 name/tmbId，严格校验 _id
    const folder = await repo.create({
      data: { teamId, tmbId: ownerId, type: AppTypeEnum.folder, name: 'Delete Parent' }
    });
    const legacyUnknownChildId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: AppCollectionName,
      row: {
        _id: legacyUnknownChildId,
        teamId: new Types.ObjectId(teamId),
        parentId: new Types.ObjectId(folder._id),
        type: 'legacy-unknown-app',
        deleteTime: new Date('2026-12-01T00:00:00.000Z')
      }
    });
    expect(
      await repo.findSubtreeNodeById({
        id: legacyUnknownChildId.toHexString(),
        view: 'deleteCleanup'
      })
    ).toEqual({
      _id: legacyUnknownChildId.toHexString(),
      type: UNKNOWN_ENUM_VALUE,
      avatar: undefined
    });
    expect(
      await repo.listSubtreeNodesByParent({
        teamId,
        parentId: folder._id,
        view: 'deleteCleanup'
      })
    ).toEqual([
      {
        _id: legacyUnknownChildId.toHexString(),
        type: UNKNOWN_ENUM_VALUE,
        avatar: undefined
      }
    ]);

    // 4. listTransferItemsByOwner 容忍未知 type、缺失 name 与历史非 Date 删除标记（保留旧 != null 语义）
    const deletedUnknownId = new Types.ObjectId();
    const stringDeleteTimeId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: AppCollectionName,
      row: {
        _id: deletedUnknownId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(ownerId),
        type: 'legacy-transfer-type',
        deleteTime: new Date('2026-12-02T00:00:00.000Z')
      }
    });
    await ctx.insertRawRow({
      table: AppCollectionName,
      row: {
        _id: stringDeleteTimeId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(ownerId),
        type: AppTypeEnum.simple,
        name: 'Corrupt DeleteTime',
        deleteTime: 'not-a-date'
      }
    });
    const transferRows = await repo.listTransferItemsByOwner({ teamId, tmbId: ownerId });
    expect(transferRows).toContainEqual({
      _id: deletedUnknownId.toHexString(),
      name: '',
      type: UNKNOWN_ENUM_VALUE,
      deleted: true
    });
    expect(transferRows).toContainEqual({
      _id: stringDeleteTimeId.toHexString(),
      name: 'Corrupt DeleteTime',
      type: AppTypeEnum.simple,
      deleted: true
    });
    expect(transferRows).toContainEqual({
      _id: folder._id,
      name: 'Delete Parent',
      type: AppTypeEnum.folder,
      deleted: false
    });

    // 5. create 与 findAdminSearchPage 保留 intro 三态（undefined 走默认 ''、null 保留 null、字符串保留原值、缺省键不补）
    const createdNullIntro = await repo.create({
      data: {
        teamId,
        tmbId: ownerId,
        name: 'Folder Null Intro',
        type: AppTypeEnum.folder,
        intro: null
      }
    });
    const createdDefaultIntro = await repo.create({
      data: { teamId, tmbId: ownerId, name: 'Folder Default Intro', type: AppTypeEnum.folder }
    });
    const rawAppCollection = getDbRuntime().bindMongoModel<AppMongoDoc, Model<AppMongoDoc>>(
      appMongoCollection
    ).collection;
    const [rawNullIntro, rawDefaultIntro] = await Promise.all([
      rawAppCollection.findOne({ _id: new Types.ObjectId(createdNullIntro._id) }),
      rawAppCollection.findOne({ _id: new Types.ObjectId(createdDefaultIntro._id) })
    ]);
    expect(rawNullIntro?.intro).toBeNull();
    expect(rawDefaultIntro?.intro).toBe('');

    const adminPage = await repo.findAdminSearchPage({ teamId, offset: 0, limit: 20 });
    expect(adminPage.list.find((item) => item._id === createdNullIntro._id)?.intro).toBeNull();
    expect(adminPage.list.find((item) => item._id === createdDefaultIntro._id)?.intro).toBe('');
    const omittedIntroAdminRow = adminPage.list.find(
      (item) => item._id === omittedUpdateTimeId.toHexString()
    );
    expect(omittedIntroAdminRow).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(omittedIntroAdminRow, 'intro')).toBe(false);

    // 6. listSystemWorkflowTools 保留原始空格搜索语义（不 trim）
    const spaceTool = await repo.create({
      data: { teamId, tmbId: ownerId, name: 'Alpha Beta', type: AppTypeEnum.workflowTool }
    });
    await repo.create({
      data: { teamId, tmbId: ownerId, name: 'Other', type: AppTypeEnum.workflowTool }
    });
    const spaceHits = await repo.listSystemWorkflowTools({ searchKey: ' ', limit: 20 });
    expect(spaceHits.map((item) => item._id)).toEqual([spaceTool._id]);
  });

  it('counts apps with teamId/teamIds intersection, types filtering, and chunked teamIds', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();
    const tmbId = createEntityId();

    await Promise.all([
      repo.create({ data: { teamId: teamA, tmbId, name: 'A Simple', type: AppTypeEnum.simple } }),
      repo.create({
        data: { teamId: teamA, tmbId, name: 'A Workflow', type: AppTypeEnum.workflow }
      }),
      repo.create({ data: { teamId: teamB, tmbId, name: 'B Simple', type: AppTypeEnum.simple } })
    ]);

    expect(await repo.count({ teamId: teamA })).toBe(2);
    expect(await repo.count({ teamIds: [teamA, teamB] })).toBe(3);
    expect(await repo.count({ teamIds: [teamA, teamB], types: [AppTypeEnum.simple] })).toBe(2);
    expect(await repo.count({ teamId: teamA, types: [] })).toBe(0);
    expect(await repo.count({ teamId: 'invalid-team-id' })).toBe(0);
    expect(await repo.count({ teamIds: [] })).toBe(0);

    // 单复数 teamId + teamIds 同时传入时取交集，禁止后者覆盖前者
    expect(await repo.count({ teamId: teamA, teamIds: [teamB] })).toBe(0);
    expect(await repo.count({ teamId: teamA, teamIds: [] })).toBe(0);
    expect(await repo.count({ teamId: teamA.toUpperCase(), teamIds: [teamA, teamB] })).toBe(2);

    // 超过单片上限的 teamIds 跨分片累加计数准确
    const chunkedTeamIds = [
      teamA,
      ...Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE - 1 }, () => createEntityId()),
      teamB
    ];
    expect(await repo.count({ teamIds: chunkedTeamIds })).toBe(3);
    expect(await repo.count({ teamIds: chunkedTeamIds, types: [AppTypeEnum.workflow] })).toBe(1);
  });
});

describe('AppRepository MongoDB index, explain, legacy upgrade & Phase 1A hybrid verification', () => {
  it('registers appMongoCollection in coreMongoCollections, upgrades legacy 12 indexes in place without drift, and uses covered IXSCAN without COLLSCAN', async () => {
    expect(coreMongoCollections).toContain(appMongoCollection);
    expect(appMongoCollection.schema.path('chatConfig.entryPoints')?.instance).toBe('Array');
    expect(appMongoCollection.indexes.some((index) => 'resourceRefs.skillIds' in index.key)).toBe(
      false
    );

    const harness = await createMongoTestHarness({ collections: [appMongoCollection] });
    try {
      const db = harness.client.connection.db!;
      await db
        .collection(AppCollectionName)
        .drop()
        .catch(() => undefined);

      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: appMongoCollection,
        expectedCreatedIndexNames: ['fg_app_model_issues'],
        legacyIndexes: [
          { key: { teamId: 1, updateTime: -1 } },
          { key: { teamId: 1, createTime: 1 } },
          { key: { teamId: 1, type: 1 } },
          { key: { teamId: 1, parentId: 1 } },
          {
            key: { teamId: 1, ancestorIds: 1 },
            options: { partialFilterExpression: { ancestorIds: { $exists: true } } }
          },
          { key: { teamId: 1, deleteTime: 1, publishedVersionId: 1 } },
          { key: { teamId: 1, deleteTime: 1, 'resourceRefs.skillIds': 1 } },
          {
            key: { scheduledTriggerConfig: 1, scheduledTriggerNextTime: -1 },
            options: { partialFilterExpression: { scheduledTriggerConfig: { $exists: true } } }
          },
          { key: { type: 1 } },
          { key: { deleteTime: 1 } },
          { key: { name: 1 } },
          { key: { tmbId: 1 } }
        ]
      });

      const repo = injectRepo(AppRepoToken);
      const model = harness.client.model(AppCollectionName);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const versionId = createEntityId();

      const folder = await repo.create({
        data: {
          teamId,
          tmbId,
          type: AppTypeEnum.folder,
          name: 'Folder Explain',
          ancestorIds: []
        }
      });
      const publishedApp = await repo.create({
        data: {
          teamId,
          tmbId,
          type: AppTypeEnum.simple,
          name: 'Published Explain App'
        }
      });
      await repo.updatePublishedVersionAndNodeVersion({ id: publishedApp._id, versionId });

      // 非文件夹文档不得写入 ancestorIds，防止污染部分索引
      const rawNonFolder = await db
        .collection(AppCollectionName)
        .findOne({ _id: new Types.ObjectId(publishedApp._id) });
      expect(
        rawNonFolder && Object.prototype.hasOwnProperty.call(rawNonFolder, 'ancestorIds')
      ).toBe(false);

      const explainParent = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listDirectTreeChildren({ teamId, parentIds: [folder._id] })
      });
      expect(explainParent.explain.hasCollscan).toBe(false);
      expect(explainParent.explain.usesIndex('teamId_1_parentId_1')).toBe(true);

      const explainAncestor = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listDescendantFolderIdsByAncestor({
            teamId,
            type: AppTypeEnum.folder,
            ancestorId: folder._id
          })
      });
      expect(explainAncestor.explain.hasCollscan).toBe(false);
      expect(explainAncestor.explain.usesIndex('teamId_1_ancestorIds_1')).toBe(true);

      // 覆盖索引范围扫描：必须零 FETCH（totalDocsExamined === 0）
      const prefix = { teamId: new Types.ObjectId(teamId), deleteTime: null };
      const rawCoveredExplain = await model
        .find(
          {},
          { _id: 0, publishedVersionId: 1 },
          {
            hint: { teamId: 1, deleteTime: 1, publishedVersionId: 1 },
            min: { ...prefix, publishedVersionId: new mongo.MinKey() },
            max: { ...prefix, publishedVersionId: new mongo.MaxKey() }
          }
        )
        .explain('executionStats');
      const inspectedCovered = inspectMongoExplainResult(rawCoveredExplain);
      expect(inspectedCovered.hasCollscan).toBe(false);
      expect(inspectedCovered.usesIndex('teamId_1_deleteTime_1_publishedVersionId_1')).toBe(true);
      expect(inspectedCovered.explain.executionStats?.totalDocsExamined).toBe(0);

      // useReadReplica: true 应传递 secondaryPreferred（在副本集或 directConnection=true 下均合法）
      const findSpy = vi.spyOn(model, 'find');
      try {
        await repo.listAuditSummariesByIds({
          teamId,
          ids: [publishedApp._id],
          useReadReplica: true
        });
        expect(findSpy).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({
            readPreference: 'secondaryPreferred',
            readConcern: { level: 'local' }
          })
        );
      } finally {
        findSpy.mockRestore();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('verifies OceanBase adversarial cases (NO_BACKSLASH_ESCAPES LIKE, 80KB text, large IN budget, CAS/modelIssues, parent-child rollback, duplicate PK, foreign tx, and SeekDB EXPLAIN)', async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error('FASTGPT_TEST_OCEANBASE_URI is required');
      }
      return;
    }

    const { createOceanBaseTestHarness } = await import('@fastgpt/dal/testing');
    const harness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [AppTableName, AppAncestorTableName, AppModelIssueTableName],
      ddls: [APP_OCEANBASE_DDL, APP_ANCESTOR_OCEANBASE_DDL, APP_MODEL_ISSUE_OCEANBASE_DDL]
    });
    const repo = injectRepo(AppRepoToken);
    const obDb = harness.db as Kysely<AppDatabase>;

    try {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const v1 = createEntityId();
      const v2 = createEntityId();

      // 1. 80KB MEDIUMTEXT name/intro/modelId + DDL 物理主键唯一约束校验（CreateAppWriteSchema 内部生成 _id，无外部重复主键写入入口）
      const longName = '应'.repeat(28_000);
      const longIntro = '简'.repeat(28_000);
      const longModelId = `m-${'z'.repeat(70_000)}`;
      const longApp = await repo.create({
        data: { teamId, tmbId, name: longName, intro: longIntro, type: AppTypeEnum.simple }
      });
      expect((await repo.findById({ id: longApp._id }))?.name).toBe(longName);
      expect((await repo.findById({ id: longApp._id }))?.intro).toBe(longIntro);

      await expect(
        obDb
          .insertInto(AppTableName)
          .values({
            _id: longApp._id,
            team_id: teamId,
            tmb_id: tmbId,
            type: AppTypeEnum.simple,
            name: 'dup',
            intro_is_null: 0,
            update_time_is_null: 0
          })
          .execute()
      ).rejects.toThrow(/Duplicate entry/i);

      // 2. NO_BACKSLASH_ESCAPES 会话下 LIKE 特殊字符（%、_、!、单反斜杠 \）无损精确匹配（通过单连接池确保同会话）
      const specialApp = await repo.create({
        data: {
          teamId,
          tmbId,
          name: 'App_100%!\\Literal',
          intro: 'desc_100%!\\end',
          type: AppTypeEnum.workflowTool
        }
      });
      await repo.create({
        data: { teamId, tmbId, name: 'AppX100abcLiteral', type: AppTypeEnum.workflowTool }
      });
      const dbNameRow = await obDb
        .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
        .executeTakeFirstOrThrow();
      const singleConnUrl = new URL(obUri);
      singleConnUrl.pathname = `/${dbNameRow.db}`;
      const { createOceanBaseRuntimeDeps } = await import('@fastgpt/dal/db/oceanbase/runtime');
      const { DbRuntime } = await import('@fastgpt/dal/db/runtime');
      const { OceanBaseAppRepository } = await import('../../../../db/repos/app/oceanbase/repo');
      const noBackslashDeps = createOceanBaseRuntimeDeps({
        mainWriteUrl: singleConnUrl.toString(),
        maxConnections: 1
      });
      const noBackslashRuntime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: singleConnUrl.toString(),
        ...noBackslashDeps
      });
      try {
        const singleExec = noBackslashRuntime.getOceanBaseExecutorResolver()({
          datasource: 'main',
          useReadReplica: false
        }) as Kysely<AppDatabase>;
        await sql`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`.execute(
          singleExec
        );
        const modeRow = await sql<{ m: string }>`SELECT @@SESSION.sql_mode AS m`.execute(
          singleExec
        );
        expect(modeRow.rows[0]?.m).toContain('NO_BACKSLASH_ESCAPES');
        const noBackslashRepo = new OceanBaseAppRepository(noBackslashRuntime);
        const specialHits = await noBackslashRepo.findList({
          filter: { teamId, searchKey: '100%!\\lit' }
        });
        expect(specialHits.map((item) => item._id)).toEqual([specialApp._id]);
        const favHits = await noBackslashRepo.listFavouriteSummariesByTeamAndIds({
          teamId,
          ids: [specialApp._id, longApp._id],
          nameSearch: '_100%!\\\\'
        });
        expect(favHits.map((item) => item._id)).toEqual([specialApp._id]);
        const dotApp = await repo.create({
          data: { teamId, tmbId, name: 'axb-rx', type: AppTypeEnum.simple }
        });
        try {
          const favRegexStrictHits = await noBackslashRepo.listFavouriteSummariesByTeamAndIds({
            teamId,
            ids: [dotApp._id, longApp._id],
            nameSearch: 'A\\.B|a.b'
          });
          expect(favRegexStrictHits.map((item) => item._id)).toEqual([dotApp._id]);
        } finally {
          await repo.deleteById({ id: dotApp._id });
        }
        const sysHits = await noBackslashRepo.listSystemWorkflowTools({
          searchKey: '100%!\\lit',
          limit: 10
        });
        expect(sysHits.map((item) => item._id)).toEqual([specialApp._id]);
      } finally {
        await noBackslashRuntime.close();
      }

      // 3. modelIssues CAS + existingModelIds + PAD SPACE 尾空格精度 + 80KB model_id
      await repo.updatePublishedVersionAndNodeVersion({
        id: longApp._id,
        versionId: v1,
        modelIssues: [
          { modelId: 'm1', status: 'disabled' },
          { modelId: longModelId, status: 'invalid', modelType: ModelTypeEnum.llm }
        ]
      });
      expect(
        await repo.findModelIssueScanPage({
          teamId,
          existingModelIds: ['m1 '],
          limit: 10
        })
      ).toEqual([]);
      expect(
        (
          await repo.findModelIssueScanPage({
            teamId,
            existingModelIds: ['m1'],
            limit: 10
          })
        ).map((row) => row._id)
      ).toEqual([longApp._id]);
      expect(
        (
          await repo.findModelIssueScanPage({
            teamId,
            existingModelIds: [longModelId],
            limit: 10
          })
        ).map((row) => row._id)
      ).toEqual([longApp._id]);

      // 空字符串 modelId 不得被丢弃，> 400 existingModelIds 必须保持租户隔离、limit 与单语句参数预算
      const emptyModelApp = await repo.create({
        data: { teamId, tmbId, name: 'EmptyModelIssue', type: AppTypeEnum.simple }
      });
      await repo.updatePublishedVersionAndNodeVersion({
        id: emptyModelApp._id,
        versionId: createEntityId(),
        modelIssues: [{ modelId: '', status: 'disabled' }]
      });
      expect(
        (
          await repo.findModelIssueScanPage({
            teamId,
            existingModelIds: [''],
            limit: 10
          })
        ).map((row) => row._id)
      ).toEqual([emptyModelApp._id]);

      const otherTenantApp = await repo.create({
        data: {
          teamId: createEntityId(),
          tmbId: createEntityId(),
          name: 'OtherTenantIssue',
          type: AppTypeEnum.simple
        }
      });
      await repo.updatePublishedVersionAndNodeVersion({
        id: otherTenantApp._id,
        versionId: createEntityId(),
        modelIssues: [{ modelId: 'm1', status: 'disabled' }]
      });
      const executorForScan = obDb.getExecutor();
      const scanSpy = vi.spyOn(executorForScan, 'executeQuery');
      try {
        const bigModelIds = [
          ...Array.from({ length: 420 }, (_, i) => `missing-model-${i}`),
          'm1',
          ''
        ];
        const scanRows = await repo.findModelIssueScanPage({
          teamId,
          existingModelIds: bigModelIds,
          limit: 1
        });
        expect(scanRows).toHaveLength(1);
        expect([longApp._id, emptyModelApp._id]).toContain(scanRows[0]!._id);
        expect(scanRows[0]!._id).not.toBe(otherTenantApp._id);
        for (const call of scanSpy.mock.calls) {
          expect(call[0]?.parameters.length ?? 0).toBeLessThanOrEqual(1_500);
          expect(call[0]?.sql.toLowerCase()).toContain('exists');
        }
      } finally {
        scanSpy.mockRestore();
      }
      const unlimitedM1Rows = await repo.findModelIssueScanPage({
        teamId,
        existingModelIds: ['m1'],
        limit: 0
      });
      expect(unlimitedM1Rows.map((row) => row._id)).toEqual([longApp._id]);

      // OceanBase JSON 列键序重排不得导致 CAS modified 误判为 true
      const casVerId = createEntityId();
      const casTime = new Date('2026-12-10T01:00:00.000Z');
      const casApp = await repo.create({
        data: { teamId, tmbId, name: 'CasKeyOrder', type: AppTypeEnum.simple }
      });
      await repo.updatePublishedVersionAndNodeVersion({
        id: casApp._id,
        versionId: casVerId,
        modelIssues: [{ modelId: 'm1', status: 'invalid', modelType: ModelTypeEnum.llm }]
      });
      await obDb
        .updateTable(AppTableName)
        .set({ update_time: casTime, update_time_is_null: 0 })
        .where('_id', '=', casApp._id)
        .execute();
      expect(
        await repo.casTouchUpdateTimeForPublishedVersion({
          teamId,
          appId: casApp._id,
          expectedVersionId: casVerId,
          nextUpdateTime: casTime,
          modelIssues: [{ modelType: ModelTypeEnum.llm, status: 'invalid', modelId: 'm1' }]
        })
      ).toBe(false);
      expect(
        await repo.casUpdatePublishedVersionPointer({
          teamId,
          appId: casApp._id,
          expectedVersionId: casVerId,
          newVersionId: casVerId,
          updateTime: casTime,
          modelIssues: [{ modelType: ModelTypeEnum.llm, status: 'invalid', modelId: 'm1' }]
        })
      ).toBe(false);

      // 并发 CAS：仅一个胜出
      const [casA, casB] = await Promise.all([
        repo.casUpdatePublishedVersionPointer({
          teamId,
          appId: longApp._id,
          expectedVersionId: v1,
          newVersionId: v2,
          updateTime: new Date('2026-12-10T00:00:00.000Z')
        }),
        repo.casUpdatePublishedVersionPointer({
          teamId,
          appId: longApp._id,
          expectedVersionId: v1,
          newVersionId: createEntityId(),
          updateTime: new Date('2026-12-10T00:00:01.000Z')
        })
      ]);
      expect([casA, casB].filter(Boolean)).toHaveLength(1);

      // 4. 父子表回滚原子性（apps + app_ancestors + app_model_issues）与 deleteById 级联清理
      const parentFolder = await repo.create({
        data: { teamId, tmbId, name: 'F1', type: AppTypeEnum.folder, ancestorIds: [] }
      });
      let rolledBackFolderId = '';
      await expect(
        runInTransaction(
          async (tx) => {
            const child = await repo.create({
              data: {
                teamId,
                tmbId,
                name: 'F2-rb',
                type: AppTypeEnum.folder,
                parentId: parentFolder._id,
                ancestorIds: [parentFolder._id]
              },
              tx
            });
            rolledBackFolderId = child._id;
            throw new Error('rollback app + ancestors');
          },
          { repos: [AppRepoToken] }
        )
      ).rejects.toThrow('rollback app + ancestors');
      expect(await repo.findById({ id: rolledBackFolderId })).toBeNull();
      expect(
        await repo.listDescendantFolderIdsByAncestor({
          teamId,
          type: AppTypeEnum.folder,
          ancestorId: parentFolder._id
        })
      ).toEqual([]);

      // 5. 大规模 appIds (> 1,200)、超半预算 pinnedFirst (700) 与重复 types (2,100) + 多维过滤均 <= 1,500 参数
      const executor = obDb.getExecutor();
      const budgetSpy = vi.spyOn(executor, 'executeQuery');
      try {
        const bigIds = [
          specialApp._id,
          ...Array.from({ length: 1_300 }, () => createEntityId()),
          longApp._id
        ];
        const pageRes = await repo.findListPage({
          filter: { teamId, appIds: bigIds },
          pinnedFirst: true,
          offset: 0,
          limit: 10
        });
        expect(pageRes.total).toBe(2);
        expect(pageRes.list.map((i) => i._id).sort()).toEqual([longApp._id, specialApp._id].sort());

        const midIds = [
          specialApp._id,
          ...Array.from({ length: 700 }, () => createEntityId()),
          longApp._id
        ];
        const midOutOfRange = await repo.findListPage({
          filter: { teamId, appIds: midIds },
          pinnedFirst: true,
          offset: 10,
          limit: 5
        });
        expect(midOutOfRange).toEqual({ list: [], total: 2 });

        const dupTypesCombined = await repo.findListPage({
          filter: {
            teamId,
            types: Array.from({ length: 2_100 }, () => AppTypeEnum.simple),
            appIds: bigIds,
            tmbIds: [tmbId, ...Array.from({ length: 300 }, () => createEntityId())],
            parentScope: {
              kind: 'rootOrParentIds',
              parentIds: [parentFolder._id, ...Array.from({ length: 300 }, () => createEntityId())]
            },
            searchKey: 'lit'
          },
          pinnedFirst: true,
          offset: 0,
          limit: 10
        });
        expect(dupTypesCombined.total).toBeGreaterThanOrEqual(0);

        for (const call of budgetSpy.mock.calls) {
          expect(call[0]?.parameters.length ?? 0).toBeLessThanOrEqual(1_500);
        }
      } finally {
        budgetSpy.mockRestore();
      }

      // 5b. findListPage(pinnedFirst: true) 单语句快照一致性：并发软删不得返回 { total: 1, list: [] }
      for (let round = 0; round < 10; round += 1) {
        const snapTeamId = createEntityId();
        const snapApp = await repo.create({
          data: { teamId: snapTeamId, tmbId, name: `Snap-${round}`, type: AppTypeEnum.simple }
        });
        const snapSpy = vi.spyOn(executor, 'executeQuery');
        try {
          const [page] = await Promise.all([
            repo.findListPage({
              filter: { teamId: snapTeamId },
              pinnedFirst: true,
              offset: 0,
              limit: 10
            }),
            repo.markDeleted({
              teamId: snapTeamId,
              appIds: [snapApp._id],
              deleteTime: new Date()
            })
          ]);
          const selectCalls = snapSpy.mock.calls.filter((call) =>
            call[0]?.sql.toLowerCase().startsWith('select ')
          );
          expect(selectCalls).toHaveLength(1);
          expect(page.total === page.list.length).toBe(true);
          expect([0, 1]).toContain(page.total);
        } finally {
          snapSpy.mockRestore();
          await repo.deleteById({ id: snapApp._id });
        }
      }

      // 5c. 602 allowedIds 置顶分页对抗并发回归：仅第 1 位 A 与第 401 位 B 命中，独立连接单条 UPDATE 同时软删 A、B，
      // 必须严格单 SQL 单 MVCC 快照（只允许 total=2 且 [A, B]，或 total=0 且 []，严禁 total=1 仅返回 A）。
      const secondConnDeps = createOceanBaseRuntimeDeps({
        mainWriteUrl: singleConnUrl.toString(),
        maxConnections: 1
      });
      const secondConnRuntime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: singleConnUrl.toString(),
        ...secondConnDeps
      });
      try {
        const secondExec = secondConnRuntime.getOceanBaseExecutorResolver()({
          datasource: 'main',
          useReadReplica: false
        }) as Kysely<AppDatabase>;
        for (let round = 0; round < 10; round += 1) {
          const chunkTeamId = createEntityId();
          const appA = await repo.create({
            data: { teamId: chunkTeamId, tmbId, name: `ChunkA-${round}`, type: AppTypeEnum.simple }
          });
          const appB = await repo.create({
            data: { teamId: chunkTeamId, tmbId, name: `ChunkB-${round}`, type: AppTypeEnum.simple }
          });
          const allowedIds = Array.from({ length: 602 }, (_, idx) => {
            if (idx === 0) return appA._id;
            if (idx === 400) return appB._id;
            return createEntityId();
          });
          const expectedPair = [appA._id, appB._id].sort();
          const chunkSpy = vi.spyOn(executor, 'executeQuery');
          try {
            if (round === 0) {
              const baselinePage = await repo.findListPage({
                filter: { teamId: chunkTeamId, allowedIds },
                pinnedFirst: true,
                offset: 0,
                limit: 10
              });
              expect(baselinePage.total).toBe(2);
              expect(baselinePage.list.map((item) => item._id).sort()).toEqual(expectedPair);
              const baselineSelects = chunkSpy.mock.calls.filter((call) =>
                call[0]?.sql.toLowerCase().startsWith('select ')
              );
              expect(baselineSelects).toHaveLength(1);
              expect(baselineSelects[0]?.[0]?.parameters.length ?? 0).toBeLessThanOrEqual(16);
              chunkSpy.mockClear();
            }

            const [concurrentPage, updateResult] = await Promise.all([
              repo.findListPage({
                filter: { teamId: chunkTeamId, allowedIds },
                pinnedFirst: true,
                offset: 0,
                limit: 10
              }),
              secondExec
                .updateTable(AppTableName)
                .set({ delete_time: new Date() })
                .where('team_id', '=', chunkTeamId)
                .where('_id', 'in', [appA._id, appB._id])
                .executeTakeFirst()
            ]);
            expect(Number(updateResult.numUpdatedRows)).toBe(2);
            const concurrentSelects = chunkSpy.mock.calls.filter((call) =>
              call[0]?.sql.toLowerCase().startsWith('select ')
            );
            expect(concurrentSelects).toHaveLength(1);
            expect(concurrentSelects[0]?.[0]?.parameters.length ?? 0).toBeLessThanOrEqual(16);

            const returnedIds = concurrentPage.list.map((item) => item._id).sort();
            const isValidSnapshot =
              (concurrentPage.total === 2 &&
                returnedIds.length === 2 &&
                returnedIds[0] === expectedPair[0] &&
                returnedIds[1] === expectedPair[1]) ||
              (concurrentPage.total === 0 && returnedIds.length === 0);
            expect(isValidSnapshot).toBe(true);
          } finally {
            chunkSpy.mockRestore();
            await repo.deleteById({ id: appA._id });
            await repo.deleteById({ id: appB._id });
          }
        }
      } finally {
        await secondConnRuntime.close();
      }

      // 6. 首行拒绝外方言（mongo）与 log 数据源事务（覆盖全部 79 个接收 tx 的公开方法，含同步抛出与空数组/非法 ID 早退路径）
      const { session: foreignMongoTx } = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: {}
      });
      const { session: logObTx } = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'log',
        nativeTx: obDb
      });
      const allTxMethodCalls = (
        tx: Parameters<Parameters<typeof runInTransaction>[0]>[0]
      ): Array<() => Promise<unknown>> => [
        () => repo.findById({ id: 'bad-id', tx }),
        () => repo.findActiveById({ id: 'bad-id', tx }),
        () => repo.findActivePublishedMetaById({ id: 'bad-id', teamId: 'bad-id', tx }),
        () => repo.findActivePublishedLockById({ id: 'bad-id', teamId: 'bad-id', tx }),
        () => repo.findTypeById({ id: 'bad-id', tx }),
        () => repo.findNameById({ id: 'bad-id', tx }),
        () => repo.findTmbIdById({ id: 'bad-id', tx }),
        () => repo.findActiveTeamScopeById({ id: 'bad-id', tx }),
        () => repo.existsDeletedById({ id: 'bad-id', tx }),
        () => repo.existsByIdAndTeam({ id: 'bad-id', teamId: 'bad-id', tx }),
        () => repo.findHiddenIdByTeam({ teamId: 'bad-id', tx }),
        () => repo.findPublishedPointerById({ id: 'bad-id', tx }),
        () => repo.findActivePublishedVersionId({ teamId: 'bad-id', appId: 'bad-id', tx }),
        () => repo.findFavouriteSummaryById({ id: 'bad-id', tx }),
        () => repo.findActiveParentIdById({ id: 'bad-id', teamId: 'bad-id', tx }),
        () => repo.findFolderStructureNode({ id: 'bad-id', tx }),
        () => repo.findFolderParentLink({ id: 'bad-id', teamId: 'bad-id', tx }),
        () =>
          repo.findFolderPathNode({ id: 'bad-id', teamId: 'bad-id', type: AppTypeEnum.folder, tx }),
        () =>
          repo.findActiveFolderScopeNodeById({
            id: 'bad-id',
            teamId: 'bad-id',
            types: [AppTypeEnum.folder],
            tx
          }),
        () => repo.findAuditSummaryById({ id: 'bad-id', tx }),
        () => repo.listDirectTreeChildren({ teamId: 'bad-id', parentIds: [], tx }),
        () => repo.listFolderStructureChildren({ teamId: 'bad-id', parentId: 'bad-id', tx }),
        () =>
          repo.listFolderLinksByParentIds({
            teamId: 'bad-id',
            parentIds: [],
            type: AppTypeEnum.folder,
            tx
          }),
        () => repo.listFolderScopeNodes({ teamId: 'bad-id', types: [AppTypeEnum.folder], tx }),
        () =>
          repo.listDescendantFolderIdsByAncestor({
            teamId: 'bad-id',
            type: AppTypeEnum.folder,
            ancestorId: 'bad-id',
            tx
          }),
        () =>
          repo.listDirectChildFolderIds({
            teamId: 'bad-id',
            type: AppTypeEnum.folder,
            parentIds: [],
            tx
          }),
        () => repo.existsActiveInFoldersByIds({ teamId: 'bad-id', ids: [], parentIds: [], tx }),
        () => repo.findSubtreeNodeById({ id: 'bad-id', view: 'owner', tx }),
        () =>
          repo.listSubtreeNodesByParent({
            teamId: 'bad-id',
            parentId: 'bad-id',
            view: 'owner',
            tx
          }),
        () => repo.listParentLinksByTeam({ teamId: 'bad-id', tx }),
        () => repo.findActiveIdsByTeamAndIds({ teamId: 'bad-id', ids: [], tx }),
        () => repo.listDeletedIdsByIds({ teamId: 'bad-id', ids: [], tx }),
        () => repo.listWorkflowToolIdsByTeamAndIds({ teamId: 'bad-id', ids: [], tx }),
        () => repo.listBasicInfoByIds({ ids: [], tx }),
        () => repo.listNameAndDeletedByIds({ ids: [], tx }),
        () => repo.listAuditSummariesByIds({ teamId: 'bad-id', ids: [], tx }),
        () => repo.listTransferItemsByOwner({ teamId: 'bad-id', tmbId: 'bad-id', tx }),
        () => repo.listOwnerRefsByTeam({ teamId: 'bad-id', tx }),
        () => repo.listByTeamAndIds({ teamId: 'bad-id', ids: [], tx }),
        () => repo.listPartialByTeamAndIds({ teamId: 'bad-id', ids: [], fields: ['_id'], tx }),
        () => repo.listLegacyMcpChildApps({ teamId: 'bad-id', parentId: 'bad-id', tx }),
        () => repo.listMcpSummariesByIds({ ids: [], types: [AppTypeEnum.mcpToolSet], tx }),
        () => repo.listMcpAppsByIds({ ids: [], types: [AppTypeEnum.mcpToolSet], tx }),
        () =>
          repo.listActiveWorkflowTools({ teamId: 'bad-id', types: [AppTypeEnum.workflowTool], tx }),
        () => repo.listFavouriteSummariesByTeamAndIds({ teamId: 'bad-id', ids: [], tx }),
        () => repo.listSystemWorkflowTools({ limit: 1, tx }),
        () => repo.listTreeLinksForFilter({ filter: { teamId: 'bad-id' }, tx }),
        () => repo.listListItemsByIds({ teamId: 'bad-id', ids: [], tx }),
        () => repo.findList({ filter: { teamId: 'bad-id' }, tx }),
        () => repo.findListPage({ filter: { teamId: 'bad-id' }, offset: 0, limit: 10, tx }),
        () => repo.findAdminSearchPage({ teamId: 'bad-id', offset: 0, limit: 10, tx }),
        () =>
          Promise.resolve().then(() =>
            repo.iterateTeamPublishedVersionIds({ teamId: 'bad-id', tx })
          ),
        () => repo.findTeamPublishedAppPointerPage({ teamId: 'bad-id', limit: 10, tx }),
        () => repo.listPublishedAppsByTeam({ teamId: 'bad-id', tx }),
        () => repo.listModelIssueCandidates({ teamId: 'bad-id', category: 'agent', tx }),
        () =>
          repo.updateModelIssuesIfCurrent({
            expected: { _id: longApp._id, teamId, publishedVersionId: undefined },
            patch: { handledModelIds: [], issues: [] },
            tx
          }),
        () => repo.listDueScheduledTriggers({ now: new Date(), tx }),
        () => repo.count({ teamId: 'bad-id', tx }),
        () => repo.create({ data: { teamId, tmbId, name: 'x', type: AppTypeEnum.simple }, tx }),
        () =>
          repo.updatePublishedVersionAndNodeVersion({
            id: 'bad-id',
            versionId: 'bad-id',
            tx
          }),
        () => repo.updateTypeById({ id: 'bad-id', type: AppTypeEnum.simple, tx }),
        () =>
          repo.updateMetadataAndReturnPreviousAvatar({
            id: 'bad-id',
            data: { updateTime: new Date() },
            tx
          }),
        () =>
          repo.updateAvatarByParent({
            teamId: 'bad-id',
            parentId: 'bad-id',
            avatar: '/x.png',
            tx
          }),
        () => repo.moveById({ id: 'bad-id', parentId: null, updateTime: new Date(), tx }),
        () =>
          repo.bulkUpdateFolderAncestorIds({
            teamId: 'bad-id',
            type: AppTypeEnum.folder,
            updates: [],
            tx
          }),
        () => repo.setInheritPermission({ id: 'bad-id', inheritPermission: false, tx }),
        () => repo.touchUpdateTimeById({ id: 'bad-id', tx }),
        () =>
          repo.updatePublishedVersionOnPublish({
            id: 'bad-id',
            updateTime: new Date(),
            version: 'v2',
            nodeVersionId: 'bad-id',
            tx
          }),
        () =>
          repo.casUpdatePublishedVersionPointer({
            teamId: 'bad-id',
            appId: 'bad-id',
            expectedVersionId: 'bad-id',
            newVersionId: 'bad-id',
            updateTime: new Date(),
            tx
          }),
        () =>
          repo.casTouchUpdateTimeForPublishedVersion({
            teamId: 'bad-id',
            appId: 'bad-id',
            expectedVersionId: 'bad-id',
            nextUpdateTime: new Date(),
            tx
          }),
        () =>
          repo.repairOrTouchPublishedVersion({
            appId: 'bad-id',
            updateTime: new Date(),
            tx
          }),
        () =>
          repo.updateScheduledTriggerNextTime({
            appId: 'bad-id',
            nextTime: null,
            tx
          }),
        () => repo.updatePin({ teamId: 'bad-id', appId: 'bad-id', isPinned: true, tx }),
        () =>
          repo.setFavouriteFlagByIds({
            teamId: 'bad-id',
            appIds: [],
            favourite: true,
            tx
          }),
        () =>
          repo.syncQuickFlags({
            teamId: 'bad-id',
            removeIds: [],
            addIds: [],
            tx
          }),
        () =>
          repo.transferOwnerAndBreakInheritById({
            id: 'bad-id',
            teamId: 'bad-id',
            fromTmbId: 'bad-id',
            toTmbId: 'bad-id',
            tx
          }),
        () =>
          repo.transferOwnerByIds({
            teamId: 'bad-id',
            fromTmbId: 'bad-id',
            toTmbId: 'bad-id',
            tx
          }),
        () => repo.markDeleted({ teamId: 'bad-id', appIds: [], deleteTime: new Date(), tx }),
        () => repo.deleteById({ id: 'bad-id', tx })
      ];
      for (const invoke of allTxMethodCalls(foreignMongoTx)) {
        await expect(invoke()).rejects.toBeInstanceOf(DbConfigurationError);
      }
      for (const invoke of allTxMethodCalls(logObTx)) {
        await expect(invoke()).rejects.toThrow(/datasource mismatch/i);
      }

      // 7. iterateDeletionRoots 识别孤立软删除根节点与父节点已软删子节点
      const deletedParent = await repo.create({
        data: { teamId, tmbId, name: 'DelParent', type: AppTypeEnum.folder, ancestorIds: [] }
      });
      const deletedChild = await repo.create({
        data: {
          teamId,
          tmbId,
          name: 'DelChild',
          type: AppTypeEnum.simple,
          parentId: deletedParent._id
        }
      });
      await repo.markDeleted({
        teamId,
        appIds: [deletedParent._id, deletedChild._id],
        deleteTime: new Date('2026-12-09T00:00:00.000Z')
      });
      const roots: string[] = [];
      for await (const root of repo.iterateDeletionRoots()) {
        roots.push(root._id);
      }
      expect(roots).toEqual([deletedParent._id]);

      // 8. deleteById 级联清理 app_ancestors / app_model_issues
      expect(await repo.deleteById({ id: longApp._id })).toBe(true);
      const orphanIssues = await obDb
        .selectFrom(AppModelIssueTableName)
        .select('app_id')
        .where('app_id', '=', longApp._id)
        .execute();
      expect(orphanIssues).toEqual([]);

      // 9. 灌入多租户噪声行（teamId 维持 200 行代表常规租户占比，另设 pubSelectivityTeamId 含 1,005 未发布 + 15 已发布以验证 published_version_id IS NOT NULL 选择性）+ ANALYZE TABLE，验证 SeekDB EXPLAIN 无全扫/多余 SORT
      const pubSelectivityTeamId = createEntityId();
      const noiseApps = Array.from({ length: 4_020 }, (_, i) => ({
        _id: createEntityId(),
        parent_id: null,
        ancestor_ids: i % 3 === 0 ? JSON.stringify([parentFolder._id]) : null,
        team_id: i < 200 ? teamId : i < 1_220 ? pubSelectivityTeamId : createEntityId(),
        tmb_id: tmbId,
        name: `noise-${i}`,
        type: i % 3 === 0 ? AppTypeEnum.folder : AppTypeEnum.simple,
        intro_is_null: 0,
        update_time: new Date(Date.UTC(2026, 11, 1, 0, Math.floor(i / 60), i % 60)),
        update_time_is_null: 0,
        create_time: new Date(Date.UTC(2026, 11, 1, 0, Math.floor(i / 60), i % 60)),
        published_version_id:
          i < 200
            ? i < 10
              ? createEntityId()
              : null
            : i < 1_220
              ? i < 215
                ? createEntityId()
                : null
              : i % 2 === 0
                ? createEntityId()
                : null,
        scheduled_trigger_config_json:
          i === 0
            ? JSON.stringify({ cronString: '0 * * * *', timezone: 'UTC', defaultPrompt: '' })
            : null,
        scheduled_trigger_next_time: i === 0 ? new Date('2026-12-01T00:00:00.000Z') : null,
        is_pinned: i % 25 === 0 ? 1 : i % 2 === 0 ? 0 : null,
        pinned_at:
          i % 25 === 0 ? new Date(Date.UTC(2026, 11, 2, 0, Math.floor(i / 60), i % 60)) : null,
        delete_time: i >= 4_010 ? new Date('2026-12-08T00:00:00.000Z') : null
      }));
      for (let offset = 0; offset < noiseApps.length; offset += 500) {
        await obDb
          .insertInto(AppTableName)
          .values(noiseApps.slice(offset, offset + 500))
          .execute();
      }
      const noiseAncestors = Array.from({ length: 300 }, (_, i) => ({
        app_id: createEntityId(),
        team_id: i < 20 ? teamId : createEntityId(),
        type: i % 3 === 0 ? AppTypeEnum.folder : AppTypeEnum.simple,
        ancestor_id: i < 5 ? parentFolder._id : createEntityId(),
        depth: 1
      }));
      await obDb.insertInto(AppAncestorTableName).values(noiseAncestors).execute();
      const noiseModelIssues = Array.from({ length: 300 }, (_, i) => ({
        app_id: createEntityId(),
        seq: 0,
        model_id: i < 5 ? 'm1' : `noise-model-${i}`,
        status: 'invalid',
        model_type: ModelTypeEnum.llm
      }));
      await obDb.insertInto(AppModelIssueTableName).values(noiseModelIssues).execute();
      await sql.raw(`ANALYZE TABLE \`${AppTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppAncestorTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppModelIssueTableName}\``).execute(obDb);

      const explainCaptured = async (run: () => Promise<unknown>): Promise<string[]> => {
        const spy = vi.spyOn(executor, 'executeQuery');
        const queries: CompiledQuery[] = [];
        try {
          await run();
          for (const call of spy.mock.calls) {
            if (call[0] !== undefined) {
              queries.push(call[0]);
            }
          }
        } finally {
          spy.mockRestore();
        }
        expect(queries.length).toBeGreaterThan(0);
        const plans: string[] = [];
        for (const query of queries) {
          const result = await obDb.executeQuery<Record<string, unknown>>(
            CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
          );
          const plan = JSON.stringify(result.rows);
          expect(plan).not.toMatch(/TABLE FULL SCAN/i);
          plans.push(plan);
        }
        return plans;
      };

      const treePlans = await explainCaptured(() =>
        repo.listDirectTreeChildren({ teamId, parentIds: [parentFolder._id] })
      );
      expect(treePlans[0]).toContain('fg_app_team_parent_del_id');

      const ancPlans = await explainCaptured(() =>
        repo.listDescendantFolderIdsByAncestor({
          teamId,
          type: AppTypeEnum.folder,
          ancestorId: parentFolder._id
        })
      );
      expect(ancPlans[0]).toContain('fg_app_anc_team_type_anc');

      const pubPtrPlans = await explainCaptured(() =>
        repo.findTeamPublishedAppPointerPage({ teamId, limit: 10 })
      );
      expect(pubPtrPlans[0]).toContain('fg_app_team_del_pub_id');

      const schedPlans = await explainCaptured(() =>
        repo.listDueScheduledTriggers({ now: new Date('2026-12-02T00:00:00.000Z') })
      );
      expect(schedPlans[0]).toContain('fg_app_sched_due');

      const modelIssuePlans = await explainCaptured(() =>
        repo.listModelIssueCandidates({ teamId, category: 'agent' })
      );
      expect(modelIssuePlans[0]).toMatch(/fg_app_model_issues|fg_app_team_update_id/);

      const delRootPlans = await explainCaptured(async () => {
        for await (const _ of repo.iterateDeletionRoots()) {
          // drain
        }
      });
      expect(delRootPlans[0]).toContain('fg_app_del_id');
      expect(delRootPlans[0]).not.toMatch(/TABLE FULL SCAN|HASH RIGHT ANTI JOIN|TOP-N SORT/i);
      if (delRootPlans[1] !== undefined) {
        expect(delRootPlans[1]).not.toMatch(/TABLE FULL SCAN/i);
      }

      const findListPinnedNoSearchPlans = await explainCaptured(() =>
        repo.findList({ filter: { teamId }, pinnedFirst: true, limit: 10 })
      );
      expect(findListPinnedNoSearchPlans[0]).toContain('fg_app_team_pin_sort_id');
      expect(findListPinnedNoSearchPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      const findListPlans = await explainCaptured(() =>
        repo.findList({ filter: { teamId, searchKey: 'App' }, pinnedFirst: true, limit: 10 })
      );
      expect(findListPlans[0]).toContain('fg_app_team_pin_sort_id');
      expect(findListPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      const findListPagePinnedNoSearchPlans = await explainCaptured(() =>
        repo.findListPage({
          filter: { teamId },
          pinnedFirst: true,
          offset: 0,
          limit: 10
        })
      );
      expect(findListPagePinnedNoSearchPlans).toHaveLength(1);
      expect(findListPagePinnedNoSearchPlans[0]).toContain('fg_app_team_pin_sort_id');
      expect(findListPagePinnedNoSearchPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      const findListPagePlans = await explainCaptured(() =>
        repo.findListPage({
          filter: { teamId, searchKey: 'App' },
          pinnedFirst: true,
          offset: 0,
          limit: 10
        })
      );
      expect(findListPagePlans).toHaveLength(1);
      expect(findListPagePlans[0]).toContain('fg_app_team_pin_sort_id');
      expect(findListPagePlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      const adminSearchPlans = await explainCaptured(() =>
        repo.findAdminSearchPage({ teamId, appName: 'App', offset: 0, limit: 10 })
      );
      expect(adminSearchPlans.every((plan) => /fg_app_team_/.test(plan))).toBe(true);

      const modelIssueScanPlans = await explainCaptured(() =>
        repo.findModelIssueScanPage({ teamId, existingModelIds: ['m1'], limit: 10 })
      );
      expect(modelIssueScanPlans[0]).toMatch(/fg_app_model_issues|fg_ami_model_hash_app/);

      const sysToolPlans = await explainCaptured(() =>
        repo.listSystemWorkflowTools({ searchKey: 'lit', limit: 10 })
      );
      expect(sysToolPlans[0]).toContain('fg_app_type_update_id');

      const favSummaryPlans = await explainCaptured(() =>
        repo.listFavouriteSummariesByTeamAndIds({ teamId, ids: [specialApp._id] })
      );
      expect(favSummaryPlans[0]).toMatch(/TABLE GET|PRIMARY|fg_app_team_/);

      const folderLinkPlans = await explainCaptured(() =>
        repo.listFolderLinksByParentIds({
          teamId,
          parentIds: [parentFolder._id],
          type: AppTypeEnum.folder
        })
      );
      expect(folderLinkPlans[0]).toContain('fg_app_team_parent_del_id');

      const transferPlans = await explainCaptured(() =>
        repo.listTransferItemsByOwner({ teamId, tmbId })
      );
      expect(transferPlans[0]).toMatch(/fg_app_team_tmb_id|fg_app_team_/);

      const pubAppsPlans = await explainCaptured(() =>
        repo.listPublishedAppsByTeam({ teamId: pubSelectivityTeamId })
      );
      expect(pubAppsPlans[0]).toContain('fg_app_team_del_pub_id');
      expect(pubAppsPlans[0]).not.toMatch(/TABLE FULL SCAN/i);

      const updateAvatarPlans = await explainCaptured(() =>
        repo.updateAvatarByParent({
          teamId,
          parentId: parentFolder._id,
          avatar: '/explain-avatar.png'
        })
      );
      expect(updateAvatarPlans[0]).toContain('fg_app_team_parent_del_id');

      const markDeletedPlans = await explainCaptured(() =>
        repo.markDeleted({
          teamId: createEntityId(),
          appIds: [createEntityId()],
          deleteTime: new Date('2026-12-10T00:00:00.000Z')
        })
      );
      expect(markDeletedPlans[0]).toMatch(/TABLE GET|PRIMARY|fg_app_team_/);
    } finally {
      await harness.close();
    }
  }, 120_000);
});
