import { sql, type Kysely } from 'kysely';
import { mongo, Types, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { AppListSortEnum, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  AppListItemSchema,
  GetAppDetailResponseSchema
} from '@fastgpt/global/openapi/core/app/common/api';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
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
  type ContractBackendContext,
  createOceanBaseExplainCapture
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
    if (backend.name === 'mongo') {
      expect(loadedMinimal?.updateTime).toBeUndefined();
    } else {
      // OceanBase 方案 A 两态边界：SQL update_time NULL 统一映射为 null，保障 list/listV2/detail 的 z.coerce.date() 契约兼容。
      expect(loadedMinimal?.updateTime).toBeNull();
    }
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
    const createdNullIntro = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.simple,
        name: 'Null Intro Created App',
        intro: null
      }
    });
    const createdEmptyIntro = await repo.create({
      data: {
        teamId,
        tmbId,
        type: AppTypeEnum.simple,
        name: 'Empty Intro Created App',
        intro: ''
      }
    });
    const partialIntroRows = await repo.listPartialByTeamAndIds({
      teamId,
      ids: [created._id, createdNullIntro._id, createdEmptyIntro._id],
      fields: ['intro']
    });
    expect(partialIntroRows.sort((a, b) => a._id.localeCompare(b._id))).toEqual(
      [
        { _id: created._id, intro: '' },
        { _id: createdNullIntro._id, intro: '' },
        { _id: createdEmptyIntro._id, intro: '' }
      ].sort((a, b) => a._id.localeCompare(b._id))
    );
    for (const row of partialIntroRows) {
      expect(Object.prototype.hasOwnProperty.call(row, 'intro')).toBe(true);
    }
    const partialWithoutIntroRows = await repo.listPartialByTeamAndIds({
      teamId,
      ids: [created._id, createdNullIntro._id, createdEmptyIntro._id],
      fields: ['name']
    });
    expect(partialWithoutIntroRows.sort((a, b) => a._id.localeCompare(b._id))).toEqual(
      [
        { _id: created._id, name: 'Contract App Renamed Twice' },
        { _id: createdNullIntro._id, name: 'Null Intro Created App' },
        { _id: createdEmptyIntro._id, name: 'Empty Intro Created App' }
      ].sort((a, b) => a._id.localeCompare(b._id))
    );
    for (const row of partialWithoutIntroRows) {
      expect(Object.prototype.hasOwnProperty.call(row, 'intro')).toBe(false);
    }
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
          published_version_id: versionId,
          model_issues_json: JSON.stringify([{ modelId: createEntityId(), status: 'disabled' }]),
          update_time: null,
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
          update_time: null,
          delete_time: null
        }
      });
      // 方案 A 两态语义：OceanBase SQL update_time NULL 统一输出 null，与 list/listV2/detail OpenAPI z.coerce.date() 契约对齐（不保留 *_is_null 三态哨兵）。
      const foundNullUpdateTime = await repo.findById({ id: nullUpdateTimeId });
      expect(foundNullUpdateTime?.updateTime).toBeNull();
      expect((await repo.findActiveById({ id: nullUpdateTimeId, teamId }))?.updateTime).toBeNull();
      expect((await repo.findById({ id: omittedUpdateTimeId }))?.updateTime).toBeNull();
      const partialNullUpdateTimeRows = await repo.listPartialByTeamAndIds({
        teamId,
        ids: [nullUpdateTimeId],
        fields: ['updateTime']
      });
      expect(partialNullUpdateTimeRows).toHaveLength(1);
      expect(partialNullUpdateTimeRows[0]?.updateTime).toBeNull();
      const partialOmittedUpdateTimeRows = await repo.listPartialByTeamAndIds({
        teamId,
        ids: [nullUpdateTimeId],
        fields: ['name']
      });
      expect(partialOmittedUpdateTimeRows).toHaveLength(1);
      expect(
        Object.prototype.hasOwnProperty.call(partialOmittedUpdateTimeRows[0], 'updateTime')
      ).toBe(false);

      const listRows = await repo.findList({ filter: { teamId } });
      const pageUnpinned = await repo.findListPage({
        filter: { teamId },
        pinnedFirst: false,
        offset: 0,
        limit: 10
      });
      const pagePinned = await repo.findListPage({
        filter: { teamId },
        pinnedFirst: true,
        offset: 0,
        limit: 10
      });
      const byIdsRows = await repo.listListItemsByIds({
        teamId,
        ids: [nullUpdateTimeId, omittedUpdateTimeId]
      });
      const publishedRows = await repo.listPublishedAppsByTeam({ teamId });
      const candidateRows = await repo.listModelIssueCandidates({ teamId, category: 'agent' });
      for (const rows of [
        listRows,
        pageUnpinned.list,
        pagePinned.list,
        byIdsRows,
        publishedRows,
        candidateRows
      ]) {
        const nullRow = rows.find((r) => r._id === nullUpdateTimeId);
        expect(nullRow).toBeDefined();
        expect(nullRow?.updateTime).toBeNull();
      }
      expect(listRows.find((r) => r._id === omittedUpdateTimeId)?.updateTime).toBeNull();

      // 验证 listV2 / detail OpenAPI 响应 Schema 接收 SQL NULL 映射后的 updateTime: null 不报 Invalid Date 500。
      const nullListItem = pagePinned.list.find((r) => r._id === nullUpdateTimeId);
      expect(nullListItem).toBeDefined();
      const parsedListItem = AppListItemSchema.parse({
        ...nullListItem,
        intro: nullListItem!.intro ?? '',
        createTime: nullListItem!.createTime ?? new Date(0),
        permission: new AppPermission({ isOwner: true }),
        sourceMember: { name: 'owner', avatar: '', status: 'active' }
      });
      expect(parsedListItem.updateTime).toEqual(new Date(0));
      const parsedDetail = GetAppDetailResponseSchema.parse({
        ...foundNullUpdateTime,
        intro: foundNullUpdateTime!.intro ?? '',
        nodes: [],
        edges: [],
        permission: new AppPermission({ isOwner: true })
      });
      expect(parsedDetail.updateTime).toEqual(new Date(0));

      // findActivePublishedLockById 使用 TolerantPersistedDateReadSchema，SQL NULL 仍归约为 undefined 供调用方回退并 CAS 写回。
      expect(await repo.findActivePublishedLockById({ id: nullUpdateTimeId, teamId })).toEqual({
        _id: nullUpdateTimeId,
        publishedVersionId: versionId,
        updateTime: undefined
      });

      // 并发空值 CAS（matchUpdateTime: true）：SQL update_time IS NULL 匹配 undefined / null，拒绝非空 Date；写入 Date 后拒绝空值并仅匹配精确 Date。
      const scanRowNullTime = await repo.findModelIssueScanRow({
        _id: nullUpdateTimeId,
        teamId,
        publishedVersionId: versionId
      });
      expect(scanRowNullTime?.updateTime).toBeNull();
      expect(
        await repo.updateModelIssuesIfCurrent({
          expected: {
            _id: nullUpdateTimeId,
            teamId,
            publishedVersionId: versionId,
            updateTime: new Date('2026-12-01T00:00:00.000Z')
          },
          matchUpdateTime: true,
          patch: { handledModelIds: ['m1'], issues: [{ modelId: 'm1', status: 'disabled' }] }
        })
      ).toBe(false);
      expect(
        await repo.updateModelIssuesIfCurrent({
          expected: {
            _id: nullUpdateTimeId,
            teamId,
            publishedVersionId: versionId,
            updateTime: undefined
          },
          matchUpdateTime: true,
          patch: { handledModelIds: ['m1'], issues: [{ modelId: 'm1', status: 'disabled' }] }
        })
      ).toBe(true);
      expect(
        await repo.updateModelIssuesIfCurrent({
          expected: {
            _id: nullUpdateTimeId,
            teamId,
            publishedVersionId: versionId,
            updateTime: null
          },
          matchUpdateTime: true,
          patch: { handledModelIds: ['m1'], issues: [{ modelId: 'm1', status: 'invalid' }] }
        })
      ).toBe(true);
      const exactUpdateTime = new Date('2026-12-05T10:00:00.000Z');
      await repo.touchUpdateTimeById({ id: nullUpdateTimeId, updateTime: exactUpdateTime });
      expect(
        await repo.updateModelIssuesIfCurrent({
          expected: {
            _id: nullUpdateTimeId,
            teamId,
            publishedVersionId: versionId,
            updateTime: undefined
          },
          matchUpdateTime: true,
          patch: { handledModelIds: ['m1'], issues: [{ modelId: 'm1', status: 'disabled' }] }
        })
      ).toBe(false);
      expect(
        await repo.updateModelIssuesIfCurrent({
          expected: {
            _id: nullUpdateTimeId,
            teamId,
            publishedVersionId: versionId,
            updateTime: exactUpdateTime
          },
          matchUpdateTime: true,
          patch: { handledModelIds: ['m1'], issues: [{ modelId: 'm1', status: 'disabled' }] }
        })
      ).toBe(true);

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
      expect(
        Object.prototype.hasOwnProperty.call(
          adminPage.list.find((item) => item._id === createdNullIntro._id),
          'intro'
        )
      ).toBe(false);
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

  it('breaks same-millisecond updateTime ties deterministically by _id descending in listSystemWorkflowTools', async () => {
    const teamId = createEntityId();
    const ownerId = createEntityId();
    const insertTools = async (
      items: Array<{
        id: string;
        name: string;
        intro: string;
        updateTime: Date;
      }>
    ) => {
      if (items.length === 0) {
        return;
      }
      if (backend.name === 'mongo') {
        const model = getDbRuntime().bindMongoModel<AppMongoDoc, Model<AppMongoDoc>>(
          appMongoCollection
        );
        await model.collection.insertMany(
          items.map((item) => ({
            _id: new Types.ObjectId(item.id),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(ownerId),
            type: AppTypeEnum.workflowTool,
            name: item.name,
            intro: item.intro,
            updateTime: item.updateTime,
            deleteTime: null
          })),
          { ordered: true }
        );
        return;
      }
      const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
        datasource: 'main',
        useReadReplica: false
      }) as Kysely<AppDatabase>;
      await obDb
        .insertInto(AppTableName)
        .values(
          items.map((item) => ({
            _id: item.id,
            team_id: teamId,
            tmb_id: ownerId,
            type: AppTypeEnum.workflowTool,
            name: item.name,
            intro: item.intro,
            update_time: item.updateTime,
            delete_time: null
          }))
        )
        .execute();
    };

    const sameMs = new Date('2026-06-15T12:00:00.000Z');
    const makeId = (prefix: string, seq: number) =>
      `${prefix}${String(seq).padStart(24 - prefix.length, '0')}`;

    // 1. 三条同毫秒工具（正序与倒序写入），验证有/无 searchKey 的全序与 limit: 1 截断均按 _id 降序。
    for (const reverseInsert of [false, true]) {
      await ctx.clearAll();
      const ids = [
        makeId('66730000000000000000', 101),
        makeId('66730000000000000000', 102),
        makeId('66730000000000000000', 103)
      ];
      const ordered = reverseInsert ? [...ids].reverse() : ids;
      await insertTools(
        ordered.map((id) => ({
          id,
          name: `TieTool-${id.slice(-3)}`,
          intro: 'TieSearch marker',
          updateTime: sameMs
        }))
      );
      const expectedDesc = [ids[2]!, ids[1]!, ids[0]!];
      for (const searchKey of [undefined, 'TieSearch']) {
        const all = await repo.listSystemWorkflowTools({ searchKey, limit: 10 });
        const topOne = await repo.listSystemWorkflowTools({ searchKey, limit: 1 });
        if (ctx.dialect === 'oceanbase') {
          expect(all.map((item) => item._id)).toEqual(expectedDesc);
          expect(topOne.map((item) => item._id)).toEqual([ids[2]!]);
        } else {
          expect(new Set(all.map((item) => item._id))).toEqual(new Set(expectedDesc));
          expect(topOne).toHaveLength(1);
          expect(expectedDesc).toContain(topOne[0]!._id);
        }
      }
    }

    // 2. 边界截断（匹配实际 API 上限：有搜索 21 条取前 20 条、无搜索 101 条取前 100 条），末两位同毫秒且正反插入对照。
    const tiedMs = new Date('2026-06-15T10:00:00.000Z');
    for (const scenario of [
      { totalNewer: 19, limit: 20, searchKey: 'BoundarySearch', lowId: 101, highId: 102 },
      { totalNewer: 99, limit: 100, searchKey: undefined, lowId: 201, highId: 202 }
    ]) {
      for (const reverseTied of [false, true]) {
        await ctx.clearAll();
        const low = makeId('66750000000000000000', scenario.lowId);
        const high = makeId('66750000000000000000', scenario.highId);
        const tiedOrder = reverseTied ? [high, low] : [low, high];
        await insertTools([
          ...Array.from({ length: scenario.totalNewer }, (_, idx) => ({
            id: makeId('66740000000000000000', idx + 1),
            name: `NewerTool-${idx}`,
            intro: scenario.searchKey ?? 'regular',
            updateTime: new Date(tiedMs.getTime() + (scenario.totalNewer - idx) * 1000)
          })),
          ...tiedOrder.map((id) => ({
            id,
            name: `TiedTool-${id.slice(-3)}`,
            intro: scenario.searchKey ?? 'regular',
            updateTime: tiedMs
          }))
        ]);

        const page = await repo.listSystemWorkflowTools({
          searchKey: scenario.searchKey,
          limit: scenario.limit
        });
        expect(page).toHaveLength(scenario.limit);
        if (ctx.dialect === 'oceanbase') {
          expect(page[scenario.limit - 1]!._id).toBe(high);
          expect(page.some((item) => item._id === low)).toBe(false);
        } else {
          expect([high, low]).toContain(page[scenario.limit - 1]!._id);
        }
      }
    }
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

  it('matches Unicode case-folding literally across search paths and enforces findModelIssueScanPage limit and trailing-space parity', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();

    // 1. Unicode 14.0.0 Simple Case Folding 等价类：Σ/ς/σ 互折，S/s/ſ 互折，İ(U+0130) 与 i 不互折
    const sigmaUpper = await repo.create({
      data: { teamId, tmbId, name: 'Alpha Σ App', type: AppTypeEnum.workflowTool }
    });
    const sigmaFinal = await repo.create({
      data: { teamId, tmbId, name: 'Alpha ς App', type: AppTypeEnum.workflowTool }
    });
    const sigmaLower = await repo.create({
      data: { teamId, tmbId, name: 'Alpha σ App', type: AppTypeEnum.workflowTool }
    });
    const dottedI = await repo.create({
      data: { teamId, tmbId, name: 'Turgİd', type: AppTypeEnum.workflowTool }
    });
    const asciiI = await repo.create({
      data: { teamId, tmbId, name: 'Turgid', type: AppTypeEnum.workflowTool }
    });
    const longS = await repo.create({
      data: { teamId, tmbId, name: 'ſung-long', type: AppTypeEnum.workflowTool }
    });
    const asciiS = await repo.create({
      data: { teamId, tmbId, name: 'sung-norm', type: AppTypeEnum.workflowTool }
    });

    const expectedSigmaIds = [sigmaUpper._id, sigmaFinal._id, sigmaLower._id].sort();
    const expectedSIds = [longS._id, asciiS._id].sort();
    const expectMatches = (actual: Array<{ _id: string }>, expected: string[]) => {
      expect(actual.map((item) => item._id).sort()).toEqual(expected);
    };

    // findList
    expectMatches(await repo.findList({ filter: { teamId, searchKey: 'σ' } }), expectedSigmaIds);
    expectMatches(await repo.findList({ filter: { teamId, searchKey: 'i' } }), [asciiI._id]);
    expectMatches(await repo.findList({ filter: { teamId, searchKey: 'ſ' } }), expectedSIds);

    // findListPage
    expectMatches(
      (await repo.findListPage({ filter: { teamId, searchKey: 'σ' }, offset: 0, limit: 20 })).list,
      expectedSigmaIds
    );
    expectMatches(
      (await repo.findListPage({ filter: { teamId, searchKey: 'i' }, offset: 0, limit: 20 })).list,
      [asciiI._id]
    );
    expectMatches(
      (await repo.findListPage({ filter: { teamId, searchKey: 'ſ' }, offset: 0, limit: 20 })).list,
      expectedSIds
    );

    // findAdminSearchPage
    expectMatches(
      (await repo.findAdminSearchPage({ teamId, appName: 'σ', offset: 0, limit: 20 })).list,
      expectedSigmaIds
    );
    expectMatches(
      (await repo.findAdminSearchPage({ teamId, appName: 'i', offset: 0, limit: 20 })).list,
      [asciiI._id]
    );
    expectMatches(
      (await repo.findAdminSearchPage({ teamId, appName: 'ſ', offset: 0, limit: 20 })).list,
      expectedSIds
    );

    // listSystemWorkflowTools（同时保留 exact-ID 分支）
    expectMatches(
      await repo.listSystemWorkflowTools({ searchKey: 'σ', limit: 20 }),
      expectedSigmaIds
    );
    expectMatches(await repo.listSystemWorkflowTools({ searchKey: 'i', limit: 20 }), [asciiI._id]);
    expectMatches(await repo.listSystemWorkflowTools({ searchKey: 'ſ', limit: 20 }), expectedSIds);
    expectMatches(
      await repo.listSystemWorkflowTools({ searchKey: dottedI._id.toUpperCase(), limit: 20 }),
      [dottedI._id]
    );

    // 2. findModelIssueScanPage：limit=-1 / 0 / 1（含与不含 existingModelIds）+ 单片/多分片尾空格精确区分
    const mApp1 = await repo.create({
      data: { teamId, tmbId, name: 'Scan1', type: AppTypeEnum.simple }
    });
    const mApp2 = await repo.create({
      data: { teamId, tmbId, name: 'Scan2', type: AppTypeEnum.simple }
    });
    await repo.updatePublishedVersionAndNodeVersion({
      id: mApp1._id,
      versionId: createEntityId(),
      modelIssues: [{ modelId: 'm-exact', status: 'disabled' }]
    });
    await repo.updatePublishedVersionAndNodeVersion({
      id: mApp2._id,
      versionId: createEntityId(),
      modelIssues: [{ modelId: 'm-exact', status: 'disabled' }]
    });
    const expectedScanIds = [mApp1._id, mApp2._id].sort();

    expect(
      (await repo.findModelIssueScanPage({ teamId, limit: 0 })).map((r) => r._id).sort()
    ).toEqual(expectedScanIds);
    expect(await repo.findModelIssueScanPage({ teamId, limit: 1 })).toEqual([
      expect.objectContaining({ _id: expectedScanIds[0] })
    ]);
    expect(await repo.findModelIssueScanPage({ teamId, limit: -1 })).toEqual([
      expect.objectContaining({ _id: expectedScanIds[0] })
    ]);
    // INT64 / MAX_SAFE_INTEGER 边界防溢出：超大 limit/offset 在双引擎均安全返回且不抛 SQL 溢出错误
    expect(
      (await repo.findModelIssueScanPage({ teamId, limit: 1e20 })).map((r) => r._id).sort()
    ).toEqual(expectedScanIds);
    const unlimitedList = await repo.findList({ filter: { teamId } });
    expect(unlimitedList.length).toBeGreaterThanOrEqual(expectedScanIds.length);
    expect(
      (await repo.findList({ filter: { teamId }, limit: 1e20 })).map((r) => r._id).sort()
    ).toEqual(unlimitedList.map((r) => r._id).sort());
    // 0 < limit < 1 截断为 0 时，findList 与 Mongo 保持一致视为不限行数，findListPage 返回空页 + 真实总数。
    expect(
      (await repo.findList({ filter: { teamId }, pinnedFirst: false, limit: 0.5 }))
        .map((r) => r._id)
        .sort()
    ).toEqual(unlimitedList.map((r) => r._id).sort());
    expect(
      (await repo.findList({ filter: { teamId }, pinnedFirst: true, limit: 0.5 }))
        .map((r) => r._id)
        .sort()
    ).toEqual(unlimitedList.map((r) => r._id).sort());
    if (ctx.dialect === 'oceanbase') {
      expect(
        await repo.findListPage({
          filter: { teamId },
          pinnedFirst: false,
          offset: 0,
          limit: 0.5
        })
      ).toEqual({ list: [], total: unlimitedList.length });
      expect(
        await repo.findListPage({
          filter: { teamId },
          pinnedFirst: true,
          offset: 0,
          limit: 0.5
        })
      ).toEqual({ list: [], total: unlimitedList.length });
      expect(
        await repo.findListPage({
          filter: { teamId },
          pinnedFirst: false,
          offset: 1e20,
          limit: 1e20
        })
      ).toEqual({ list: [], total: unlimitedList.length });
      expect(
        await repo.findListPage({
          filter: { teamId },
          pinnedFirst: true,
          offset: 1e20,
          limit: 1e20
        })
      ).toEqual({ list: [], total: unlimitedList.length });
      expect(
        await repo.findListPage({
          filter: { teamId },
          pinnedFirst: true,
          offset: Number.MAX_SAFE_INTEGER - 1,
          limit: 100
        })
      ).toEqual({ list: [], total: unlimitedList.length });
    }

    expect(
      (
        await repo.findModelIssueScanPage({
          teamId,
          existingModelIds: ['m-exact'],
          limit: 0
        })
      )
        .map((r) => r._id)
        .sort()
    ).toEqual(expectedScanIds);
    expect(
      await repo.findModelIssueScanPage({
        teamId,
        existingModelIds: ['m-exact'],
        limit: 1
      })
    ).toEqual([expect.objectContaining({ _id: expectedScanIds[0] })]);
    expect(
      await repo.findModelIssueScanPage({
        teamId,
        existingModelIds: ['m-exact'],
        limit: -1
      })
    ).toEqual([expect.objectContaining({ _id: expectedScanIds[0] })]);

    // 单片与跨分片（> 400）尾空格精确区分：'m-exact ' 不得命中 'm-exact'
    expect(
      await repo.findModelIssueScanPage({
        teamId,
        existingModelIds: ['m-exact '],
        limit: 10
      })
    ).toEqual([]);
    const multiChunkTrailingMiss = [
      ...Array.from({ length: 420 }, (_, i) => `miss-${i}`),
      'm-exact '
    ];
    expect(
      await repo.findModelIssueScanPage({
        teamId,
        existingModelIds: multiChunkTrailingMiss,
        limit: 10
      })
    ).toEqual([]);
    const multiChunkExactHit = [...Array.from({ length: 420 }, (_, i) => `miss-${i}`), 'm-exact'];
    expect(
      await repo.findModelIssueScanPage({
        teamId,
        existingModelIds: multiChunkExactHit,
        limit: -1
      })
    ).toEqual([expect.objectContaining({ _id: expectedScanIds[0] })]);
  });

  it('rejects invalid and trailing-space entity IDs consistently in model issue scan/update and folder ancestor rewrites', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const versionId = createEntityId();
    const expectedError = { name: backend.name === 'mongo' ? 'BSONError' : 'ZodError' };

    const rootFolder = await repo.create({
      data: { teamId, tmbId, name: 'Strict Root', type: AppTypeEnum.folder }
    });
    const childFolder = await repo.create({
      data: {
        teamId,
        tmbId,
        name: 'Strict Child',
        type: AppTypeEnum.folder,
        parentId: rootFolder._id,
        ancestorIds: [rootFolder._id]
      }
    });

    // 非法外层 item.id 仍按既有契约跳过，不抛错也不破坏原路径
    await repo.bulkUpdateFolderAncestorIds({
      teamId,
      type: AppTypeEnum.folder,
      updates: [{ id: 'bad-id', ancestorIds: [rootFolder._id] }]
    });
    // ancestorIds 含非法或尾空格 ID 时两库均须拒绝，且主表/子表路径保持原值仍可正常回读
    for (const badAncestorId of ['bad-id', `${rootFolder._id} `]) {
      await expect(
        repo.bulkUpdateFolderAncestorIds({
          teamId,
          type: AppTypeEnum.folder,
          updates: [{ id: childFolder._id, ancestorIds: [rootFolder._id, badAncestorId] }]
        })
      ).rejects.toMatchObject(expectedError);
    }
    expect((await repo.findById({ id: childFolder._id }))?.ancestorIds).toEqual([rootFolder._id]);
    expect(
      (
        await repo.findActiveFolderScopeNodeById({
          id: childFolder._id,
          teamId,
          types: [AppTypeEnum.folder]
        })
      )?.ancestorIds
    ).toEqual([rootFolder._id]);

    const publishedApp = await repo.create({
      data: {
        teamId,
        tmbId,
        name: 'Strict Model Issue App',
        type: AppTypeEnum.simple
      }
    });
    await repo.updatePublishedVersionAndNodeVersion({
      id: publishedApp._id,
      versionId,
      modelIssues: [{ modelId: 'm1', status: 'disabled' }]
    });

    // 缺 publishedVersionId 时保持早退 null / false 契约
    expect(
      await repo.findModelIssueScanRow({
        _id: publishedApp._id,
        teamId,
        publishedVersionId: undefined
      })
    ).toBeNull();
    expect(
      await repo.updateModelIssuesIfCurrent({
        expected: { _id: publishedApp._id, teamId, publishedVersionId: undefined },
        patch: { handledModelIds: ['m1'], issues: [{ modelId: 'm2', status: 'invalid' }] }
      })
    ).toBe(false);

    // 合法大写 24-hex 规范化后可正常读取与更新
    const upperScanRow = await repo.findModelIssueScanRow({
      _id: publishedApp._id.toUpperCase(),
      teamId: teamId.toUpperCase(),
      publishedVersionId: versionId.toUpperCase()
    });
    expect(upperScanRow?._id).toBe(publishedApp._id);
    expect(upperScanRow?.modelIssues).toEqual([{ modelId: 'm1', status: 'disabled' }]);

    // _id / teamId / publishedVersionId 为非法或带尾空格时两库均须拒绝且不改写 m1
    for (const badId of ['bad-id', `${publishedApp._id} `]) {
      await expect(
        repo.findModelIssueScanRow({ _id: badId, teamId, publishedVersionId: versionId })
      ).rejects.toMatchObject(expectedError);
      await expect(
        repo.updateModelIssuesIfCurrent({
          expected: { _id: badId, teamId, publishedVersionId: versionId },
          patch: { handledModelIds: ['m1'], issues: [{ modelId: 'm2', status: 'invalid' }] }
        })
      ).rejects.toMatchObject(expectedError);
    }
    for (const badTeamId of ['bad-id', `${teamId} `]) {
      await expect(
        repo.findModelIssueScanRow({
          _id: publishedApp._id,
          teamId: badTeamId,
          publishedVersionId: versionId
        })
      ).rejects.toMatchObject(expectedError);
      await expect(
        repo.updateModelIssuesIfCurrent({
          expected: { _id: publishedApp._id, teamId: badTeamId, publishedVersionId: versionId },
          patch: { handledModelIds: ['m1'], issues: [{ modelId: 'm2', status: 'invalid' }] }
        })
      ).rejects.toMatchObject(expectedError);
    }
    for (const badVersionId of ['bad-id', `${versionId} `]) {
      await expect(
        repo.findModelIssueScanRow({
          _id: publishedApp._id,
          teamId,
          publishedVersionId: badVersionId
        })
      ).rejects.toMatchObject(expectedError);
      await expect(
        repo.updateModelIssuesIfCurrent({
          expected: { _id: publishedApp._id, teamId, publishedVersionId: badVersionId },
          patch: { handledModelIds: ['m1'], issues: [{ modelId: 'm2', status: 'invalid' }] }
        })
      ).rejects.toMatchObject(expectedError);
    }

    const unchanged = await repo.findModelIssueScanRow({
      _id: publishedApp._id,
      teamId,
      publishedVersionId: versionId
    });
    expect(unchanged?.modelIssues).toEqual([{ modelId: 'm1', status: 'disabled' }]);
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

      // 0. 校验精简后的 apps 物理列与复合索引结构（确认已去除 2 个 *_is_null 与 4 个冗余生成列，保留 pin_rank/pin_sort_time）
      const columnInfo = await sql<{ Field: string; Extra: string }>`
        SHOW COLUMNS FROM \`apps\`
      `.execute(obDb);
      const columnByName = new Map(columnInfo.rows.map((col) => [col.Field, col.Extra]));
      for (const droppedCol of [
        'intro_is_null',
        'update_time_is_null',
        'has_scheduled_trigger_config',
        'has_model_issues',
        'is_published',
        'is_deleted'
      ]) {
        expect(columnByName.has(droppedCol), `expected ${droppedCol} dropped`).toBe(false);
      }
      expect(columnByName.get('pin_rank')).toMatch(/STORED GENERATED/i);
      expect(columnByName.get('pin_sort_time')).toMatch(/STORED GENERATED/i);

      const indexInfo = await sql<{
        Key_name: string;
        Seq_in_index: number;
        Column_name: string;
      }>`SHOW INDEX FROM \`apps\``.execute(obDb);
      const indexCols = new Map<string, string[]>();
      for (const row of [...indexInfo.rows].sort((a, b) => a.Seq_in_index - b.Seq_in_index)) {
        const list = indexCols.get(row.Key_name) ?? [];
        list.push(row.Column_name);
        indexCols.set(row.Key_name, list);
      }
      expect(indexCols.has('fg_app_model_issues')).toBe(false);
      expect(indexCols.get('fg_app_team_del_pub_id')).toEqual([
        'team_id',
        'delete_time',
        '_id',
        'published_version_id'
      ]);
      expect(indexCols.get('fg_app_sched_due')).toEqual(['scheduled_trigger_next_time', '_id']);
      expect(indexCols.get('fg_app_del_id')).toEqual([
        'delete_time',
        '_id',
        'team_id',
        'parent_id'
      ]);
      expect(indexCols.get('fg_app_del_pub_id_type')).toEqual([
        'delete_time',
        '_id',
        'published_version_id',
        'type'
      ]);
      expect(indexCols.get('fg_app_team_pin_sort_id')).toEqual([
        'team_id',
        'delete_time',
        'pin_rank',
        'pin_sort_time',
        '_id'
      ]);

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
            name: 'dup'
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
        const originalModeRow = await sql<{ m: string }>`SELECT @@SESSION.sql_mode AS m`.execute(
          singleExec
        );
        const originalSqlMode = originalModeRow.rows[0]?.m ?? '';
        await sql`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`.execute(
          singleExec
        );
        try {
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

          // 同一 NO_BACKSLASH_ESCAPES 连接上完整执行 create/update/publish/modelIssues/read-back/reverse-lookup 闭环（零 ERROR 3140 与反斜杠翻倍）
          const runNbTx = async <T>(
            fn: (tx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<T>
          ): Promise<T> =>
            singleExec.transaction().execute(async (trx) => {
              const { session, dispose } = createManagedDbSession({
                dialect: 'oceanbase',
                datasource: 'main',
                nativeTx: trx
              });
              try {
                const res = await fn(session);
                dispose('committed');
                return res;
              } catch (error) {
                dispose('aborted');
                throw error;
              }
            });
          const nbTeamId = createEntityId();
          const nbFolder = await noBackslashRepo.create({
            data: {
              teamId: nbTeamId,
              tmbId,
              name: 'Folder\\One"Root',
              intro: 'intro\\with"quote',
              type: AppTypeEnum.folder,
              ancestorIds: []
            }
          });
          const nbApp = await runNbTx((tx) =>
            noBackslashRepo.create({
              data: {
                teamId: nbTeamId,
                tmbId,
                parentId: nbFolder._id,
                ancestorIds: [nbFolder._id],
                name: 'App\\One',
                version: 'v2',
                avatar: '/icon\\a"b.png',
                intro: 'Line\\One"Quote',
                templateId: 'tpl\\one"id',
                pluginData: { pluginUniId: 'uni\\one"id' },
                type: AppTypeEnum.simple
              },
              tx
            })
          );
          const nbVersionId = createEntityId();
          const nbModelId = 'vendor\\model"1';
          try {
            const loadedNbApp = await noBackslashRepo.findById({ id: nbApp._id });
            expect(loadedNbApp?.name).toBe('App\\One');
            expect(loadedNbApp?.version).toBe('v2');
            expect(loadedNbApp?.avatar).toBe('/icon\\a"b.png');
            expect(loadedNbApp?.intro).toBe('Line\\One"Quote');
            expect(loadedNbApp?.templateId).toBe('tpl\\one"id');
            expect(loadedNbApp?.pluginData).toEqual({ pluginUniId: 'uni\\one"id' });

            await runNbTx(async (tx) => {
              await noBackslashRepo.updateMetadataAndReturnPreviousAvatar({
                id: nbApp._id,
                data: {
                  name: 'App\\Two',
                  avatar: '/icon\\two"b.png',
                  intro: 'Updated\\Intro"2',
                  updateTime: new Date('2026-12-11T00:00:00.000Z')
                },
                tx
              });
              await noBackslashRepo.updateAvatarByParent({
                teamId: nbTeamId,
                parentId: nbFolder._id,
                avatar: '/parent\\avatar"3.png',
                tx
              });
              await noBackslashRepo.updatePublishedVersionAndNodeVersion({
                id: nbApp._id,
                versionId: nbVersionId,
                modelIssues: [{ modelId: nbModelId, status: 'disabled' }],
                tx
              });
              await noBackslashRepo.updatePublishedVersionOnPublish({
                id: nbApp._id,
                updateTime: new Date('2026-12-11T01:00:00.000Z'),
                version: 'v2',
                nodeVersionId: nbVersionId,
                scheduledTriggerConfig: {
                  cronString: '0 * * * *',
                  timezone: 'UTC',
                  defaultPrompt: 'run\\now"ok'
                },
                modelIssues: [{ modelId: nbModelId, status: 'invalid' }],
                tx
              });
              await noBackslashRepo.moveById({
                id: nbApp._id,
                parentId: nbFolder._id,
                ancestorIds: [nbFolder._id],
                updateTime: new Date('2026-12-11T02:00:00.000Z'),
                tx
              });
              await noBackslashRepo.bulkUpdateFolderAncestorIds({
                teamId: nbTeamId,
                type: AppTypeEnum.folder,
                updates: [{ id: nbFolder._id, ancestorIds: [] }],
                tx
              });
            });

            const afterNbUpdates = await noBackslashRepo.findById({ id: nbApp._id });
            expect(afterNbUpdates?.name).toBe('App\\Two');
            expect(afterNbUpdates?.avatar).toBe('/parent\\avatar"3.png');
            expect(afterNbUpdates?.intro).toBe('Updated\\Intro"2');
            expect(afterNbUpdates?.version).toBe('v2');
            expect(afterNbUpdates?.pluginData).toEqual({
              pluginUniId: 'uni\\one"id',
              nodeVersion: nbVersionId
            });
            expect(afterNbUpdates?.scheduledTriggerConfig).toEqual({
              cronString: '0 * * * *',
              timezone: 'UTC',
              defaultPrompt: 'run\\now"ok'
            });

            // 校验子表 app_model_issues.model_id 原值与 SHA2 生成列均未发生反斜杠翻倍
            const rawIssue = await singleExec
              .selectFrom(AppModelIssueTableName)
              .select(['model_id'])
              .where('app_id', '=', nbApp._id)
              .executeTakeFirstOrThrow();
            expect(rawIssue.model_id).toBe(nbModelId);

            expect(
              (
                await noBackslashRepo.findModelIssueScanPage({
                  teamId: nbTeamId,
                  existingModelIds: [nbModelId],
                  limit: 10
                })
              ).map((row) => row._id)
            ).toEqual([nbApp._id]);
            expect(
              await noBackslashRepo.findModelIssueScanPage({
                teamId: nbTeamId,
                existingModelIds: ['vendor\\\\model"1'],
                limit: 10
              })
            ).toEqual([]);
            expect(
              await noBackslashRepo.findModelIssueScanPage({
                teamId: nbTeamId,
                existingModelIds: [`${nbModelId} `],
                limit: 10
              })
            ).toEqual([]);

            expect(
              (
                await noBackslashRepo.findList({
                  filter: { teamId: nbTeamId, searchKey: 'App\\Two' }
                })
              ).map((item) => item._id)
            ).toEqual([nbApp._id]);
          } finally {
            await runNbTx(async (tx) => {
              await noBackslashRepo.deleteById({ id: nbApp._id, tx });
              await noBackslashRepo.deleteById({ id: nbFolder._id, tx });
            });
          }
        } finally {
          await sql`SET SESSION sql_mode = ${originalSqlMode}`.execute(singleExec);
        }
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
        .set({ update_time: casTime })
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

      // 8. deleteById 级联清理 app_ancestors / app_model_issues（含主表缺失孤儿行在外部 tx 回滚/提交/幂等重试及非 tx 分支）
      expect(await repo.deleteById({ id: longApp._id })).toBe(true);
      const orphanIssues = await obDb
        .selectFrom(AppModelIssueTableName)
        .select('app_id')
        .where('app_id', '=', longApp._id)
        .execute();
      expect(orphanIssues).toEqual([]);

      const seedAppOrphans = async (targetAppId: string) => {
        await obDb
          .insertInto(AppAncestorTableName)
          .values({
            app_id: targetAppId,
            team_id: teamId,
            type: AppTypeEnum.folder,
            ancestor_id: parentFolder._id,
            depth: 1
          })
          .execute();
        await obDb
          .insertInto(AppModelIssueTableName)
          .values({
            app_id: targetAppId,
            seq: 0,
            model_id: 'orphan-model',
            status: 'invalid',
            model_type: ModelTypeEnum.llm
          })
          .execute();
      };
      const countAppOrphans = async (
        targetAppId: string,
        db: typeof obDb = obDb
      ): Promise<{ ancestors: number; issues: number }> => {
        const [ancRow, issueRow] = await Promise.all([
          db
            .selectFrom(AppAncestorTableName)
            .select((eb) => eb.fn.countAll<string>().as('cnt'))
            .where('app_id', '=', targetAppId)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom(AppModelIssueTableName)
            .select((eb) => eb.fn.countAll<string>().as('cnt'))
            .where('app_id', '=', targetAppId)
            .executeTakeFirstOrThrow()
        ]);
        return { ancestors: Number(ancRow.cnt), issues: Number(issueRow.cnt) };
      };

      const txOrphanAppId = createEntityId();
      await seedAppOrphans(txOrphanAppId);
      await expect(
        runInTransaction(
          async (tx) => {
            expect(await repo.deleteById({ id: txOrphanAppId, tx })).toBe(false);
            throw new Error('simulated app orphan external tx rollback');
          },
          { repos: [AppRepoToken] }
        )
      ).rejects.toThrow('simulated app orphan external tx rollback');
      expect(await countAppOrphans(txOrphanAppId)).toEqual({ ancestors: 1, issues: 1 });
      expect(
        await runInTransaction((tx) => repo.deleteById({ id: txOrphanAppId, tx }), {
          repos: [AppRepoToken]
        })
      ).toBe(false);
      expect(await countAppOrphans(txOrphanAppId)).toEqual({ ancestors: 0, issues: 0 });
      expect(
        await runInTransaction((tx) => repo.deleteById({ id: txOrphanAppId, tx }), {
          repos: [AppRepoToken]
        })
      ).toBe(false);

      const nonTxOrphanAppId = createEntityId();
      await seedAppOrphans(nonTxOrphanAppId);
      expect(await repo.deleteById({ id: nonTxOrphanAppId })).toBe(false);
      expect(await countAppOrphans(nonTxOrphanAppId)).toEqual({ ancestors: 0, issues: 0 });
      expect(await repo.deleteById({ id: nonTxOrphanAppId })).toBe(false);

      // 9. 灌入多租户噪声行（teamId 维持 200 行代表常规租户占比，含真实直接子文件夹、祖先链路、空/非数组 model_issues_json 与无配置 scheduled_trigger_next_time 边界行；另设 pubSelectivityTeamId 含 1,005 未发布 + 15 已发布以验证 fg_app_team_del_pub_id 选择性，以及 106 条软删记录跨 2 批含同/异 delete_time 游标遍历 + 1 条子行软删父行核验）+ ANALYZE TABLE，验证 SeekDB EXPLAIN 无全扫/多余 SORT
      const pubSelectivityTeamId = createEntityId();
      const sharedDelTeamId = createEntityId();
      const sharedDelParentId = createEntityId();
      const noiseApps = Array.from({ length: 4_020 }, (_, i) => {
        const isSeededDirectChildFolder = i === 0 || i === 3 || i === 6;
        const isSharedDelParent = i === 4_018;
        const isSharedDelChild = i === 4_019;
        return {
          _id: isSharedDelParent ? sharedDelParentId : createEntityId(),
          parent_id: isSeededDirectChildFolder
            ? parentFolder._id
            : isSharedDelChild
              ? sharedDelParentId
              : null,
          ancestor_ids: i % 3 === 0 ? JSON.stringify([parentFolder._id]) : null,
          team_id:
            i < 200
              ? teamId
              : i < 1_220
                ? pubSelectivityTeamId
                : isSharedDelParent || isSharedDelChild
                  ? sharedDelTeamId
                  : createEntityId(),
          tmb_id: i < 200 ? (i % 5 === 0 ? tmbId : createEntityId()) : createEntityId(),
          name: `noise-${i}`,
          type:
            i === 4
              ? AppTypeEnum.workflowTool
              : i % 3 === 0
                ? AppTypeEnum.folder
                : AppTypeEnum.simple,
          update_time: new Date(Date.UTC(2026, 11, 1, 0, Math.floor(i / 60), i % 60)),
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
                : i % 20 === 0
                  ? createEntityId()
                  : null,
          model_issues_json:
            i === 11
              ? '[]'
              : i === 13
                ? '{}'
                : i === 4
                  ? JSON.stringify([{ modelId: 'm1', status: 'disabled' }])
                  : null,
          scheduled_trigger_config_json:
            i === 0
              ? JSON.stringify({ cronString: '0 * * * *', timezone: 'UTC', defaultPrompt: '' })
              : null,
          scheduled_trigger_next_time:
            i === 0 || i === 1 ? new Date('2026-12-01T00:00:00.000Z') : null,
          is_pinned: i % 25 === 0 ? 1 : i % 2 === 0 ? 0 : null,
          pinned_at:
            i % 25 === 0 ? new Date(Date.UTC(2026, 11, 2, 0, Math.floor(i / 60), i % 60)) : null,
          delete_time:
            i >= 3_914
              ? i >= 4_016
                ? new Date('2026-12-09T00:00:00.000Z')
                : new Date('2026-12-08T00:00:00.000Z')
              : null
        };
      });
      const seededDirectChildFolderIds = [noiseApps[0]!._id, noiseApps[3]!._id, noiseApps[6]!._id];
      const seededDescendantFolderIds = [noiseApps[0]!._id, noiseApps[3]!._id];
      for (let offset = 0; offset < noiseApps.length; offset += 500) {
        await obDb
          .insertInto(AppTableName)
          .values(noiseApps.slice(offset, offset + 500))
          .execute();
      }
      const noiseAncestors = Array.from({ length: 300 }, (_, i) => ({
        app_id:
          i < seededDescendantFolderIds.length ? seededDescendantFolderIds[i]! : createEntityId(),
        team_id: i < 20 ? teamId : createEntityId(),
        type:
          i < seededDescendantFolderIds.length || i % 3 === 0
            ? AppTypeEnum.folder
            : AppTypeEnum.simple,
        ancestor_id: i < seededDescendantFolderIds.length ? parentFolder._id : createEntityId(),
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
      const hiddenExplainAppId = createEntityId();
      await obDb
        .insertInto(AppTableName)
        .values({
          _id: hiddenExplainAppId,
          parent_id: null,
          ancestor_ids: null,
          team_id: teamId,
          tmb_id: tmbId,
          name: 'hidden-explain-app',
          type: AppTypeEnum.hidden,
          update_time: new Date('2026-12-01T00:00:00.000Z'),
          create_time: new Date('2026-12-01T00:00:00.000Z'),
          delete_time: null
        })
        .execute();
      const minDateDelAppId = createEntityId();
      await obDb
        .insertInto(AppTableName)
        .values({
          _id: minDateDelAppId,
          parent_id: null,
          ancestor_ids: null,
          team_id: sharedDelTeamId,
          tmb_id: tmbId,
          name: 'min-date-deleted-app',
          type: AppTypeEnum.simple,
          update_time: new Date('2026-12-01T00:00:00.000Z'),
          create_time: new Date('2026-12-01T00:00:00.000Z'),
          delete_time: new Date('1000-01-01T00:00:00.000Z')
        })
        .execute();
      await sql.raw(`ANALYZE TABLE \`${AppTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppAncestorTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppModelIssueTableName}\``).execute(obDb);

      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: AppRepoToken
      });
      const explainNonTx = async (run: () => Promise<unknown>): Promise<string[]> => {
        const entries = await explainQueries(await captureNonTx(run));
        expect(entries.length).toBeGreaterThan(0);
        for (const entry of entries) {
          expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
        }
        return entries.map((entry) => entry.plan);
      };
      const explainTx = async (
        run: (tx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
      ): Promise<string[]> => {
        const entries = await explainQueries(await captureRolledBackTx(run));
        expect(entries.length).toBeGreaterThan(0);
        for (const entry of entries) {
          expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
        }
        return entries.map((entry) => entry.plan);
      };

      let directTreeChildren: Array<{ _id: string }> = [];
      const treePlans = await explainNonTx(async () => {
        directTreeChildren = await repo.listDirectTreeChildren({
          teamId,
          parentIds: [parentFolder._id]
        });
      });
      expect(directTreeChildren.map((item) => item._id).sort()).toEqual(
        [...seededDirectChildFolderIds].sort()
      );
      expect(treePlans[0]).toContain('fg_app_team_parent_del_id');

      let descendantFolderIds: string[] = [];
      const ancPlans = await explainNonTx(async () => {
        descendantFolderIds = await repo.listDescendantFolderIdsByAncestor({
          teamId,
          type: AppTypeEnum.folder,
          ancestorId: parentFolder._id
        });
      });
      expect([...descendantFolderIds].sort()).toEqual([...seededDescendantFolderIds].sort());
      expect(ancPlans[0]).toContain('fg_app_anc_team_type_anc');

      // findTeamPublishedAppPointerPage：覆盖 limit 2（首页 + 第 2 页游标）与生产页长 limit 500，验证命中团队索引且无 SORT / 全扫
      let pubPage1: Array<{ _id: string; publishedVersionId?: string }> = [];
      const pubPtrPage1Plans = await explainNonTx(async () => {
        pubPage1 = await repo.findTeamPublishedAppPointerPage({
          teamId: pubSelectivityTeamId,
          limit: 2
        });
      });
      expect(pubPage1).toHaveLength(2);
      expect(pubPtrPage1Plans[0]).toContain('fg_app_team_del_pub_id');
      expect(pubPtrPage1Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      let pubPage2: Array<{ _id: string; publishedVersionId?: string }> = [];
      const pubPtrPage2Plans = await explainNonTx(async () => {
        pubPage2 = await repo.findTeamPublishedAppPointerPage({
          teamId: pubSelectivityTeamId,
          afterAppId: pubPage1[1]!._id,
          limit: 2
        });
      });
      expect(pubPage2).toHaveLength(2);
      expect(pubPtrPage2Plans[0]).toContain('fg_app_team_del_pub_id');
      expect(pubPtrPage2Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      let pubPage500: Array<{ _id: string; publishedVersionId?: string }> = [];
      const pubPtrPage500Plans = await explainNonTx(async () => {
        pubPage500 = await repo.findTeamPublishedAppPointerPage({
          teamId: pubSelectivityTeamId,
          limit: 500
        });
      });
      expect(pubPage500).toHaveLength(15);
      expect(pubPtrPage500Plans[0]).toContain('fg_app_team_del_pub_id');
      expect(pubPtrPage500Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      // iterateTeamPublishedVersionIds：同步验证游标遍历命中团队索引且无 SORT / 全扫，结果与 pointerPage 一致
      const iteratedVersionIds: string[] = [];
      const iterPubVerPlans = await explainNonTx(async () => {
        for await (const versionId of repo.iterateTeamPublishedVersionIds({
          teamId: pubSelectivityTeamId
        })) {
          iteratedVersionIds.push(versionId);
        }
      });
      expect(iteratedVersionIds).toEqual(
        pubPage500
          .map((item) => item.publishedVersionId)
          .filter((v): v is string => v !== undefined)
      );
      expect(iterPubVerPlans[0]).toContain('fg_app_team_del_pub_id');
      expect(iterPubVerPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      let dueTriggers: Array<{ _id: string }> = [];
      const schedPlans = await explainNonTx(async () => {
        dueTriggers = await repo.listDueScheduledTriggers({
          now: new Date('2026-12-02T00:00:00.000Z')
        });
      });
      // i === 0 含配置须命中，i === 1 仅有 next_time 无 config 须被过滤排除。
      expect(dueTriggers.some((item) => item._id === noiseApps[0]!._id)).toBe(true);
      expect(dueTriggers.some((item) => item._id === noiseApps[1]!._id)).toBe(false);
      expect(schedPlans[0]).toContain('fg_app_sched_due');

      let agentIssueCandidates: Array<{ _id: string }> = [];
      const modelIssuePlans = await explainNonTx(async () => {
        agentIssueCandidates = await repo.listModelIssueCandidates({ teamId, category: 'agent' });
      });
      // 过滤排除 model_issues_json 为 NULL / '[]' / '{}' 的行，仅返回含真实问题数组的候选应用。
      expect(agentIssueCandidates.length).toBeGreaterThanOrEqual(1);
      expect(agentIssueCandidates.some((item) => item._id === noiseApps[11]!._id)).toBe(false);
      expect(agentIssueCandidates.some((item) => item._id === noiseApps[13]!._id)).toBe(false);
      expect(modelIssuePlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_update_id,Reverse\)\s*\|/
      );
      expect(modelIssuePlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN|\|\s*SORT\s*\|/i);

      let toolIssueCandidates: Array<{ _id: string }> = [];
      const toolIssuePlans = await explainNonTx(async () => {
        toolIssueCandidates = await repo.listModelIssueCandidates({ teamId, category: 'tool' });
      });
      expect(toolIssueCandidates.some((item) => item._id === noiseApps[4]!._id)).toBe(true);
      expect(toolIssuePlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_type_del_id\)\s*\|/
      );
      expect(toolIssuePlans[0]).not.toMatch(/TABLE FULL SCAN|fg_app_type_update_id/i);

      // 按库内全部软删行计算预期根 ID 集合，精确捕获跨页同时间戳漏行/重复及 DATETIME(3) 合法下界行
      const allDeletedRows = await obDb
        .selectFrom(AppTableName)
        .select(['_id', 'team_id', 'parent_id'])
        .where('delete_time', 'is not', null)
        .execute();
      const deletedKeySet = new Set(allDeletedRows.map((row) => `${row.team_id}:${row._id}`));
      const expectedRootIds = allDeletedRows
        .filter(
          (row) => row.parent_id === null || !deletedKeySet.has(`${row.team_id}:${row.parent_id}`)
        )
        .map((row) => row._id)
        .sort();
      const deletionRoots: Array<{ _id: string; teamId: string }> = [];
      const delRootCaptured = await captureNonTx(async () => {
        for await (const root of repo.iterateDeletionRoots()) {
          deletionRoots.push(root);
        }
      });
      expect(deletionRoots.length).toBeGreaterThan(100);
      expect(deletionRoots.map((root) => root._id).sort()).toEqual(expectedRootIds);
      expect(deletionRoots.some((root) => root._id === minDateDelAppId)).toBe(true);
      expect(deletionRoots.some((root) => root._id === sharedDelParentId)).toBe(true);
      expect(deletionRoots.some((root) => root._id === noiseApps[4_019]!._id)).toBe(false);
      const delRootEntries = await explainQueries(delRootCaptured);
      const delFirstBatchEntries = delRootEntries.filter(
        (entry) =>
          /order by\s+`?delete_time`?\s+asc,\s*`?_id`?\s+asc/i.test(entry.sql) &&
          !/`?_id`?\s*>/i.test(entry.sql)
      );
      const delCursorPageEntries = delRootEntries.filter(
        (entry) =>
          /order by\s+`?delete_time`?\s+asc,\s*`?_id`?\s+asc/i.test(entry.sql) &&
          /`?_id`?\s*>/i.test(entry.sql)
      );
      const delParentCheckEntries = delRootEntries.filter(
        (entry) =>
          !/order by\s+`?delete_time`?\s+asc/i.test(entry.sql) &&
          /`?_id`?\s+in\s*\(/i.test(entry.sql)
      );
      expect(delFirstBatchEntries).toHaveLength(1);
      expect(delCursorPageEntries.length).toBeGreaterThanOrEqual(1);
      expect(delParentCheckEntries.length).toBeGreaterThanOrEqual(1);
      for (const entry of delRootEntries) {
        expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
      }
      for (const entry of [...delFirstBatchEntries, ...delCursorPageEntries]) {
        expect(entry.plan, entry.sql).toContain('fg_app_del_id');
        expect(entry.plan, entry.sql).toMatch(/TABLE RANGE SCAN/i);
        expect(entry.plan, entry.sql).not.toMatch(/always true|HASH RIGHT ANTI JOIN|TOP-N SORT/i);
      }
      for (const entry of delParentCheckEntries) {
        expect(entry.plan, entry.sql).toMatch(/TABLE (?:GET|RANGE SCAN)|PRIMARY|fg_app_/);
      }

      const findListPinnedNoSearchPlans = await explainNonTx(() =>
        repo.findList({ filter: { teamId }, pinnedFirst: true, limit: 10 })
      );
      expect(findListPinnedNoSearchPlans[0]).toContain('fg_app_team_pin_sort_id');
      expect(findListPinnedNoSearchPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      const findListPlans = await explainNonTx(() =>
        repo.findList({ filter: { teamId, searchKey: 'App' }, pinnedFirst: true, limit: 10 })
      );
      expect(findListPlans[0]).toContain('fg_app_team_pin_sort_id');
      expect(findListPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      const findListPagePinnedNoSearchPlans = await explainNonTx(() =>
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

      const findListPagePlans = await explainNonTx(() =>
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

      // 大集合 JSON_TABLE EXPLAIN（> 900 appIds）
      const jsonTableIds = [
        specialApp._id,
        ...Array.from({ length: 1_250 }, () => createEntityId())
      ];
      let jsonTableRes: { list: unknown[]; total: number } = { list: [], total: 0 };
      const jsonTablePlans = await explainNonTx(async () => {
        jsonTableRes = await repo.findListPage({
          filter: { teamId, appIds: jsonTableIds },
          pinnedFirst: true,
          offset: 0,
          limit: 10
        });
      });
      expect(jsonTableRes.total).toBe(1);
      expect(jsonTablePlans[0]).toMatch(/fg_app_team_|PRIMARY/);

      const adminSearchPlans = await explainNonTx(() =>
        repo.findAdminSearchPage({ teamId, appName: 'App', offset: 0, limit: 10 })
      );
      expect(adminSearchPlans.every((plan) => /fg_app_team_/.test(plan))).toBe(true);

      const modelIssueScanPlans = await explainNonTx(() =>
        repo.findModelIssueScanPage({ teamId, existingModelIds: ['m1'], limit: 10 })
      );
      expect(modelIssueScanPlans[0]).toContain('fg_ami_model_hash_app');

      // 全局 findModelIssueScanPage（无 teamId）：覆盖 limit 5 / 50 / 500（生产页长）/ 0 及第 2 页游标，验证稳定命中 fg_app_del_pub_id_type 且无全表扫/排序
      let globalScanPage1: Array<{ _id: string }> = [];
      const globalScanPage1Plans = await explainNonTx(async () => {
        globalScanPage1 = await repo.findModelIssueScanPage({ limit: 5 });
      });
      expect(globalScanPage1).toHaveLength(5);
      expect(globalScanPage1Plans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_del_pub_id_type\)\s*\|/
      );
      expect(globalScanPage1Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      let globalScanPage2: Array<{ _id: string }> = [];
      const globalScanPage2Plans = await explainNonTx(async () => {
        globalScanPage2 = await repo.findModelIssueScanPage({
          afterAppId: globalScanPage1[4]!._id,
          limit: 5
        });
      });
      expect(globalScanPage2).toHaveLength(5);
      expect(globalScanPage2Plans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_del_pub_id_type\)\s*\|/
      );
      expect(globalScanPage2Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      let globalScan50Page1: Array<{ _id: string }> = [];
      const globalScan50Page1Plans = await explainNonTx(async () => {
        globalScan50Page1 = await repo.findModelIssueScanPage({ limit: 50 });
      });
      expect(globalScan50Page1).toHaveLength(50);
      expect(globalScan50Page1Plans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_del_pub_id_type\)\s*\|/
      );
      expect(globalScan50Page1Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      let globalScan50Page2: Array<{ _id: string }> = [];
      const globalScan50Page2Plans = await explainNonTx(async () => {
        globalScan50Page2 = await repo.findModelIssueScanPage({
          afterAppId: globalScan50Page1[49]!._id,
          limit: 50
        });
      });
      expect(globalScan50Page2).toHaveLength(50);
      expect(globalScan50Page2Plans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_del_pub_id_type\)\s*\|/
      );
      expect(globalScan50Page2Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      let globalScan500: Array<{ _id: string }> = [];
      const globalScan500Plans = await explainNonTx(async () => {
        globalScan500 = await repo.findModelIssueScanPage({ limit: 500 });
      });
      expect(globalScan500.length).toBeGreaterThan(100);
      expect(globalScan500Plans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_del_pub_id_type\)\s*\|/
      );
      expect(globalScan500Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      let globalScanUnbounded: Array<{ _id: string }> = [];
      const globalScanUnboundedPlans = await explainNonTx(async () => {
        globalScanUnbounded = await repo.findModelIssueScanPage({ limit: 0 });
      });
      expect(globalScanUnbounded.map((row) => row._id)).toEqual(
        globalScan500.map((row) => row._id)
      );
      expect(globalScanUnboundedPlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_del_pub_id_type\)\s*\|/
      );
      expect(globalScanUnboundedPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      // 团队态 findModelIssueScanPage（无 existingModelIds，limit 500）：验证不误用全局 hint，稳定命中 fg_app_team_del_pub_id
      let teamScan500: Array<{ _id: string }> = [];
      const teamScan500Plans = await explainNonTx(async () => {
        teamScan500 = await repo.findModelIssueScanPage({
          teamId: pubSelectivityTeamId,
          limit: 500
        });
      });
      expect(teamScan500.length).toBeGreaterThan(0);
      expect(teamScan500Plans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_del_pub_id\)\s*\|/
      );
      expect(teamScan500Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      // 验证修正列序后的 fg_app_team_type_del_id (team_id, type, delete_time, _id) 命中 findHiddenIdByTeam 与 count({ teamId, types })
      let foundHiddenId: string | null = null;
      const hiddenPlans = await explainNonTx(async () => {
        foundHiddenId = await repo.findHiddenIdByTeam({ teamId });
      });
      expect(foundHiddenId).toBe(hiddenExplainAppId);
      expect(hiddenPlans[0]).toContain('fg_app_team_type_del_id');
      const countByTypePlans = await explainNonTx(() =>
        repo.count({ teamId, types: [AppTypeEnum.folder] })
      );
      expect(countByTypePlans[0]).toContain('fg_app_team_type_del_id');

      const sysToolPlans = await explainNonTx(() =>
        repo.listSystemWorkflowTools({ searchKey: 'lit', limit: 10 })
      );
      expect(sysToolPlans[0]).toContain('fg_app_type_update_id');

      const favSummaryPlans = await explainNonTx(() =>
        repo.listFavouriteSummariesByTeamAndIds({ teamId, ids: [specialApp._id] })
      );
      expect(favSummaryPlans[0]).toMatch(/TABLE GET|PRIMARY|fg_app_team_/);

      let folderLinks: Array<{ _id: string }> = [];
      const folderLinkPlans = await explainNonTx(async () => {
        folderLinks = await repo.listFolderLinksByParentIds({
          teamId,
          parentIds: [parentFolder._id],
          type: AppTypeEnum.folder
        });
      });
      expect(folderLinks.map((item) => item._id).sort()).toEqual(
        [...seededDirectChildFolderIds].sort()
      );
      expect(folderLinkPlans[0]).toContain('fg_app_team_parent_del_id');

      const transferPlans = await explainNonTx(() =>
        repo.listTransferItemsByOwner({ teamId, tmbId })
      );
      expect(transferPlans[0]).toMatch(/fg_app_team_tmb_id|fg_app_team_/);

      // 连续 3 次验证高选择性团队（1,005 未发布 + 15 已发布）无 ids 分支确定性命中 fg_app_team_del_pub_id 且无排序/全扫，有 ids 分支走主键定位
      for (let runIdx = 0; runIdx < 3; runIdx += 1) {
        let pubApps: unknown[] = [];
        const pubAppsPlans = await explainNonTx(async () => {
          pubApps = await repo.listPublishedAppsByTeam({ teamId: pubSelectivityTeamId });
        });
        expect(pubApps).toHaveLength(15);
        expect(pubAppsPlans[0]).toContain('fg_app_team_del_pub_id');
        expect(pubAppsPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);
      }
      const pubByIdsPlans = await explainNonTx(async () => {
        const subset = await repo.listPublishedAppsByTeam({
          teamId: pubSelectivityTeamId,
          ids: pubPage1.map((item) => item._id)
        });
        expect(subset).toHaveLength(2);
      });
      expect(pubByIdsPlans[0]).toMatch(
        /TABLE (?:GET|RANGE SCAN)\s*\|\s*apps(?:\(PRIMARY\))?\s*\|/i
      );
      expect(pubByIdsPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN/i);

      // 真实命中行写/软删/硬删 EXPLAIN（在回滚事务内执行，核验受影响行数与索引命中）
      const explainChild = await repo.create({
        data: {
          teamId,
          tmbId,
          parentId: parentFolder._id,
          ancestorIds: [parentFolder._id],
          name: 'Explain Child',
          type: AppTypeEnum.simple
        }
      });
      await repo.updatePublishedVersionAndNodeVersion({
        id: explainChild._id,
        versionId: createEntityId(),
        modelIssues: [{ modelId: 'm1', status: 'disabled' }]
      });
      try {
        let avatarAffected = 0;
        const updateAvatarPlans = await explainTx(async (tx) => {
          avatarAffected = await repo.updateAvatarByParent({
            teamId,
            parentId: parentFolder._id,
            avatar: '/explain-avatar.png',
            tx
          });
        });
        expect(avatarAffected).toBeGreaterThanOrEqual(1);
        expect(updateAvatarPlans[0]).toContain('fg_app_team_parent_del_id');

        let softDeleted = 0;
        const markDeletedPlans = await explainTx(async (tx) => {
          softDeleted = await repo.markDeleted({
            teamId,
            appIds: [explainChild._id],
            deleteTime: new Date('2026-12-10T00:00:00.000Z'),
            tx
          });
        });
        expect(softDeleted).toBe(1);
        expect(markDeletedPlans[0]).toMatch(/TABLE GET|PRIMARY|fg_app_team_/);

        let hardDeleted = false;
        const deleteCaptured = await captureRolledBackTx(async (tx) => {
          hardDeleted = await repo.deleteById({ id: explainChild._id, tx });
        });
        const deleteEntries = await explainQueries(deleteCaptured);
        expect(hardDeleted).toBe(true);
        // 锁序：先删 apps 主表，再删 app_ancestors / app_model_issues 子表，保持父表优先锁序且清理孤儿行。
        expect(deleteEntries).toHaveLength(3);
        expect(deleteEntries[0]?.sql.toLowerCase()).toMatch(/^delete from `apps`/);
        expect(deleteEntries[1]?.sql.toLowerCase()).toMatch(/^delete from `app_ancestors`/);
        expect(deleteEntries[2]?.sql.toLowerCase()).toMatch(/^delete from `app_model_issues`/);
        for (const entry of deleteEntries) {
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
          expect(entry.plan, entry.sql).toMatch(
            /TABLE (?:GET|RANGE SCAN)\s*\|\s*(?:app_ancestors|app_model_issues|apps)/
          );
        }
      } finally {
        await repo.deleteById({ id: explainChild._id });
      }

      // 10. 高占比大团队分布（4,000 行中目标团队占 3,600 行 = 90%，3,570 未发布 + 30 已发布，223 条非空异常数组含 142 agent + 10 tool + 71 folder，两张子表各 300 行）+ ANALYZE TABLE，
      // 验证团队态 findModelIssueScanPage（首页 3 连测 + 真实游标续页 + limit 0 + EXISTS 保留）与 listModelIssueCandidates（agent 3 连测逆序范围扫无 SORT + tool 固定团队租户索引）
      await obDb.deleteFrom(AppModelIssueTableName).execute();
      await obDb.deleteFrom(AppAncestorTableName).execute();
      await obDb.deleteFrom(AppTableName).execute();

      const dominantTeamId = createEntityId();
      const dominantTmbId = createEntityId();
      const secondaryTmbId = createEntityId();
      const probeFolderIds = Array.from({ length: 1_250 }, () => createEntityId());
      const dominantFixture = Array.from({ length: 4_000 }, (_, i) => {
        const isDominant = i < 3_600;
        const isPublished = isDominant ? i < 30 : i % 20 === 0;
        const isHiddenTarget = isDominant && i === 3_599;
        const isFolderTarget = isDominant && i >= 3_579 && i < 3_599;
        const isTargetHit = isDominant && i < 230;
        const isPinned = isDominant && i % 10 === 0;
        const isMainOwner = isDominant && (i < 190 || (i >= 230 && i < 3_118));
        const type = isHiddenTarget
          ? AppTypeEnum.hidden
          : isDominant
            ? i < 142
              ? i % 3 === 0
                ? AppTypeEnum.simple
                : i % 3 === 1
                  ? AppTypeEnum.chatAgent
                  : AppTypeEnum.workflow
              : i < 152
                ? AppTypeEnum.workflowTool
                : i < 223
                  ? AppTypeEnum.folder
                  : i % 5 === 0
                    ? AppTypeEnum.folder
                    : AppTypeEnum.simple
            : AppTypeEnum.simple;
        const issues: Array<{
          modelId: string;
          status: 'disabled';
        }> | null = isDominant
          ? i < 5
            ? [{ modelId: 'm1', status: 'disabled' as const }]
            : i < 223
              ? [{ modelId: `dominant-noise-model-${i}`, status: 'disabled' as const }]
              : null
          : i < 3_677
            ? [{ modelId: `dominant-noise-model-${i}`, status: 'disabled' as const }]
            : null;
        const modelIssuesJson =
          issues !== null
            ? JSON.stringify(issues)
            : isDominant && i === 223
              ? '[]'
              : isDominant && i === 224
                ? '{}'
                : null;
        return {
          issues,
          row: {
            _id: createEntityId(),
            parent_id: isFolderTarget ? probeFolderIds[(i - 3_579) % 3]! : null,
            ancestor_ids: null,
            team_id: isDominant ? dominantTeamId : createEntityId(),
            tmb_id: isDominant ? (isMainOwner ? dominantTmbId : secondaryTmbId) : createEntityId(),
            name: isHiddenTarget
              ? 'Target-hidden-excluded'
              : isTargetHit
                ? `Target-dominant-${i}`
                : isFolderTarget
                  ? `Target-folder-${i}`
                  : `dominant-${i}`,
            type,
            update_time: new Date(Date.UTC(2026, 11, 2, 0, Math.floor(i / 60), i % 60)),
            create_time: new Date(Date.UTC(2026, 11, 2, 0, Math.floor(i / 60), i % 60)),
            published_version_id: isPublished ? createEntityId() : null,
            model_issues_json: modelIssuesJson,
            is_pinned: isPinned ? 1 : 0,
            pinned_at: isPinned
              ? new Date(Date.UTC(2026, 11, 3, 0, Math.floor(i / 60), i % 60))
              : null,
            delete_time: null
          }
        };
      });
      const dominantRows = dominantFixture.map((item) => item.row);
      for (let offset = 0; offset < dominantRows.length; offset += 500) {
        await obDb
          .insertInto(AppTableName)
          .values(dominantRows.slice(offset, offset + 500))
          .execute();
      }
      await obDb
        .insertInto(AppAncestorTableName)
        .values(
          Array.from({ length: 300 }, (_, i) => ({
            app_id: dominantRows[i]!._id,
            team_id: dominantTeamId,
            type: AppTypeEnum.folder,
            ancestor_id: createEntityId(),
            depth: 1
          }))
        )
        .execute();
      const dominantExistingModelAppIds = dominantRows
        .slice(0, 5)
        .map((row) => row._id)
        .sort();
      const dominantIssueRows = dominantFixture.flatMap((item) =>
        (item.issues ?? []).map((issue, seq) => ({
          app_id: item.row._id,
          seq,
          model_id: issue.modelId,
          status: issue.status,
          model_type: null
        }))
      );
      expect(dominantIssueRows).toHaveLength(300);
      await obDb.insertInto(AppModelIssueTableName).values(dominantIssueRows).execute();
      await sql.raw(`ANALYZE TABLE \`${AppTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppAncestorTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppModelIssueTableName}\``).execute(obDb);

      const expectedDominantPublishedIds = dominantRows
        .slice(0, 30)
        .map((row) => row._id)
        .sort();
      const expectedDominantAgentCandidateIds = dominantRows
        .slice(0, 142)
        .sort((left, right) => {
          const timeDiff = right.update_time.getTime() - left.update_time.getTime();
          return timeDiff !== 0
            ? timeDiff
            : right._id > left._id
              ? 1
              : right._id < left._id
                ? -1
                : 0;
        })
        .map((row) => row._id);
      const expectedDominantToolCandidateIds = dominantRows
        .slice(142, 152)
        .sort((left, right) => {
          const timeDiff = right.update_time.getTime() - left.update_time.getTime();
          return timeDiff !== 0
            ? timeDiff
            : right._id > left._id
              ? 1
              : right._id < left._id
                ? -1
                : 0;
        })
        .map((row) => row._id);

      // 团队态 findModelIssueScanPage（大团队 90% 占比、低发布率 30/3,600、limit 500）：连续 3 次首页 + 真实游标续页 + limit 0 均稳定走 fg_app_team_del_pub_id 范围扫描且无 SORT/全扫
      for (let runIdx = 0; runIdx < 3; runIdx += 1) {
        let dominantScan500: Array<{ _id: string }> = [];
        const dominantScan500Plans = await explainNonTx(async () => {
          dominantScan500 = await repo.findModelIssueScanPage({
            teamId: dominantTeamId,
            limit: 500
          });
        });
        expect(dominantScan500.map((row) => row._id)).toEqual(expectedDominantPublishedIds);
        expect(dominantScan500Plans[0]).toMatch(
          /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_del_pub_id\)\s*\|/
        );
        expect(dominantScan500Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN|\|\s*SORT\s*\|/i);
      }

      let dominantScanPage1: Array<{ _id: string }> = [];
      const dominantScanPage1Plans = await explainNonTx(async () => {
        dominantScanPage1 = await repo.findModelIssueScanPage({
          teamId: dominantTeamId,
          limit: 5
        });
      });
      expect(dominantScanPage1.map((row) => row._id)).toEqual(
        expectedDominantPublishedIds.slice(0, 5)
      );
      expect(dominantScanPage1Plans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_del_pub_id\)\s*\|/
      );
      expect(dominantScanPage1Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN|\|\s*SORT\s*\|/i);

      let dominantScanPage2: Array<{ _id: string }> = [];
      const dominantScanPage2Plans = await explainNonTx(async () => {
        dominantScanPage2 = await repo.findModelIssueScanPage({
          teamId: dominantTeamId,
          afterAppId: dominantScanPage1[4]!._id,
          limit: 500
        });
      });
      expect(dominantScanPage2.map((row) => row._id)).toEqual(
        expectedDominantPublishedIds.slice(5)
      );
      expect(dominantScanPage2Plans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_del_pub_id\)\s*\|/
      );
      expect(dominantScanPage2Plans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN|\|\s*SORT\s*\|/i);

      let dominantScanUnbounded: Array<{ _id: string }> = [];
      const dominantScanUnboundedPlans = await explainNonTx(async () => {
        dominantScanUnbounded = await repo.findModelIssueScanPage({
          teamId: dominantTeamId,
          limit: 0
        });
      });
      expect(dominantScanUnbounded.map((row) => row._id)).toEqual(expectedDominantPublishedIds);
      expect(dominantScanUnboundedPlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_del_pub_id\)\s*\|/
      );
      expect(dominantScanUnboundedPlans[0]).not.toMatch(
        /TOP-N SORT|TABLE FULL SCAN|\|\s*SORT\s*\|/i
      );

      // 保留 existingModelIds 的 EXISTS 子表索引路径（不强制团队扫描 hint）
      let dominantScanExisting: Array<{ _id: string }> = [];
      const dominantScanExistingPlans = await explainNonTx(async () => {
        dominantScanExisting = await repo.findModelIssueScanPage({
          teamId: dominantTeamId,
          existingModelIds: ['m1'],
          limit: 500
        });
      });
      expect(dominantScanExisting.map((row) => row._id)).toEqual(dominantExistingModelAppIds);
      expect(dominantScanExistingPlans[0]).toContain('fg_ami_model_hash_app');

      // 大团队 listModelIssueCandidates：agent 连续 3 次稳定走 fg_app_team_update_id 逆序范围扫描且无额外 SORT/全扫；tool 固定租户索引 fg_app_team_type_del_id
      for (let runIdx = 0; runIdx < 3; runIdx += 1) {
        let dominantAgentCandidates: Array<{ _id: string }> = [];
        const dominantAgentPlans = await explainNonTx(async () => {
          dominantAgentCandidates = await repo.listModelIssueCandidates({
            teamId: dominantTeamId,
            category: 'agent'
          });
        });
        expect(dominantAgentCandidates.map((row) => row._id)).toEqual(
          expectedDominantAgentCandidateIds
        );
        expect(dominantAgentPlans[0]).toMatch(
          /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_update_id,Reverse\)\s*\|/
        );
        expect(dominantAgentPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN|\|\s*SORT\s*\|/i);
      }

      let dominantToolCandidates: Array<{ _id: string }> = [];
      const dominantToolPlans = await explainNonTx(async () => {
        dominantToolCandidates = await repo.listModelIssueCandidates({
          teamId: dominantTeamId,
          category: 'tool'
        });
      });
      expect(dominantToolCandidates.map((row) => row._id)).toEqual(
        expectedDominantToolCandidateIds
      );
      expect(dominantToolPlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_type_del_id\)\s*\|/
      );
      expect(dominantToolPlans[0]).not.toMatch(/TABLE FULL SCAN|fg_app_type_update_id/i);

      // 对称核验大团队 90% 占比下其余团队发布查询（listPublishedAppsByTeam / findTeamPublishedAppPointerPage / iterateTeamPublishedVersionIds）同样无全扫/SORT
      let dominantPublishedList: Array<{ _id: string }> = [];
      const dominantPublishedListPlans = await explainNonTx(async () => {
        dominantPublishedList = await repo.listPublishedAppsByTeam({ teamId: dominantTeamId });
      });
      expect(dominantPublishedList.map((row) => row._id).sort()).toEqual(
        expectedDominantPublishedIds
      );
      expect(dominantPublishedListPlans[0]).toContain('fg_app_team_del_pub_id');
      expect(dominantPublishedListPlans[0]).not.toMatch(
        /TOP-N SORT|TABLE FULL SCAN|\|\s*SORT\s*\|/i
      );

      let dominantPointerPage: Array<{ _id: string; publishedVersionId?: string }> = [];
      const dominantPointerPlans = await explainNonTx(async () => {
        dominantPointerPage = await repo.findTeamPublishedAppPointerPage({
          teamId: dominantTeamId,
          limit: 500
        });
      });
      expect(dominantPointerPage.map((row) => row._id)).toEqual(expectedDominantPublishedIds);
      expect(dominantPointerPlans[0]).toContain('fg_app_team_del_pub_id');
      expect(dominantPointerPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN|\|\s*SORT\s*\|/i);

      const dominantIteratedVersionIds: string[] = [];
      const dominantIterVersionPlans = await explainNonTx(async () => {
        for await (const versionId of repo.iterateTeamPublishedVersionIds({
          teamId: dominantTeamId
        })) {
          dominantIteratedVersionIds.push(versionId);
        }
      });
      expect(dominantIteratedVersionIds).toEqual(
        dominantPointerPage
          .map((item) => item.publishedVersionId)
          .filter((v): v is string => v !== undefined)
      );
      expect(dominantIterVersionPlans[0]).toContain('fg_app_team_del_pub_id');
      expect(dominantIterVersionPlans[0]).not.toMatch(/TOP-N SORT|TABLE FULL SCAN|\|\s*SORT\s*\|/i);

      // 大团队 90% 占比下有命中的置顶搜索（对标 listV2 团队所有者搜索：searchKey='Target'、excludeHidden=true、rootOrParentIds([])、pinnedFirst=true，命中 230 条含 23 条置顶 + 1 条被排除的 hidden）：
      // 断言首页与续页（含跨置顶/非置顶边界页、深页与越界页）重复 3 次 EXPLAIN 均保留单语句一致快照，总数、ID 顺序精确且整条 SQL（含计数 c 与明细 p）零全表扫描
      const sortDominantExpectedIds = (rows: typeof dominantRows, pinnedFirst: boolean) =>
        [...rows]
          .sort((left, right) => {
            if (pinnedFirst) {
              const pinDiff = (right.is_pinned === 1 ? 1 : 0) - (left.is_pinned === 1 ? 1 : 0);
              if (pinDiff !== 0) return pinDiff;
            }
            const leftTime = (
              pinnedFirst && left.is_pinned === 1 ? left.pinned_at : left.update_time
            )!.getTime();
            const rightTime = (
              pinnedFirst && right.is_pinned === 1 ? right.pinned_at : right.update_time
            )!.getTime();
            const timeDiff = rightTime - leftTime;
            return timeDiff !== 0
              ? timeDiff
              : right._id > left._id
                ? 1
                : right._id < left._id
                  ? -1
                  : 0;
          })
          .map((row) => row._id);

      const expectedDominantTargetPinnedIds = sortDominantExpectedIds(
        dominantRows.slice(0, 230),
        true
      );

      const pinnedSearchFilter = {
        teamId: dominantTeamId,
        searchKey: 'Target',
        excludeHidden: true,
        parentScope: { kind: 'rootOrParentIds' as const, parentIds: [] as string[] }
      };
      for (const offset of [0, 10, 20, 90, 230]) {
        for (let runIdx = 0; runIdx < 3; runIdx += 1) {
          let pageRes: { list: Array<{ _id: string }>; total: number } = { list: [], total: 0 };
          const pagePlans = await explainNonTx(async () => {
            pageRes = await repo.findListPage({
              filter: pinnedSearchFilter,
              pinnedFirst: true,
              offset,
              limit: 10,
              includePinnedFields: true
            });
          });
          expect(pageRes.total).toBe(230);
          expect(pageRes.list.map((item) => item._id)).toEqual(
            expectedDominantTargetPinnedIds.slice(offset, offset + 10)
          );
          expect(pagePlans).toHaveLength(1);
          expect(pagePlans[0]).toMatch(
            /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_parent_del_id\)\s*\|/
          );
          expect(pagePlans[0]).toMatch(
            /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_pin_sort_id,Reverse\)\s*\|/
          );
          expect(pagePlans[0]).not.toMatch(/TABLE FULL SCAN|TOP-N SORT/i);
        }
      }

      // 对称校验：无 parentScope 的大团队置顶搜索走 fg_app_team_del_pub_id 计数且无全扫；无 searchKey 的 excludeHidden+rootOnly 与非置顶搜索计数分支同样零全扫；
      // 带 scopedIds（appIds）时不盲加团队前缀提示，保留主键定位
      let dominantNoParentSearchRes: { list: Array<{ _id: string }>; total: number } = {
        list: [],
        total: 0
      };
      const dominantNoParentSearchPlans = await explainNonTx(async () => {
        dominantNoParentSearchRes = await repo.findListPage({
          filter: { teamId: dominantTeamId, searchKey: 'Target', excludeHidden: true },
          pinnedFirst: true,
          offset: 0,
          limit: 10
        });
      });
      const expectedDominantAllTargetPinnedIds = sortDominantExpectedIds(
        dominantRows.filter(
          (row) =>
            row.team_id === dominantTeamId &&
            row.type !== AppTypeEnum.hidden &&
            row.name.startsWith('Target-')
        ),
        true
      );
      expect(dominantNoParentSearchRes.total).toBe(250);
      expect(dominantNoParentSearchRes.list.map((item) => item._id)).toEqual(
        expectedDominantAllTargetPinnedIds.slice(0, 10)
      );
      expect(dominantNoParentSearchPlans).toHaveLength(1);
      expect(dominantNoParentSearchPlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_del_pub_id\)\s*\|/
      );
      expect(dominantNoParentSearchPlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_pin_sort_id,Reverse\)\s*\|/
      );
      expect(dominantNoParentSearchPlans[0]).not.toMatch(/TABLE FULL SCAN|TOP-N SORT/i);

      let dominantUnpinnedSearchRes: { list: Array<{ _id: string }>; total: number } = {
        list: [],
        total: 0
      };
      const dominantUnpinnedSearchPlans = await explainNonTx(async () => {
        dominantUnpinnedSearchRes = await repo.findListPage({
          filter: pinnedSearchFilter,
          pinnedFirst: false,
          offset: 10,
          limit: 10
        });
      });
      expect(dominantUnpinnedSearchRes.total).toBe(230);
      expect(dominantUnpinnedSearchRes.list).toHaveLength(10);
      expect(dominantUnpinnedSearchPlans).toHaveLength(2);
      expect(dominantUnpinnedSearchPlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_parent_del_id\)\s*\|/
      );
      expect(dominantUnpinnedSearchPlans[1]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_update_id,Reverse\)\s*\|/
      );

      let dominantRootNoSearchRes: { list: Array<{ _id: string }>; total: number } = {
        list: [],
        total: 0
      };
      const dominantRootNoSearchPlans = await explainNonTx(async () => {
        dominantRootNoSearchRes = await repo.findListPage({
          filter: {
            teamId: dominantTeamId,
            excludeHidden: true,
            parentScope: { kind: 'rootOnly' }
          },
          pinnedFirst: true,
          offset: 0,
          limit: 10
        });
      });
      expect(dominantRootNoSearchRes.total).toBe(3_579);
      expect(dominantRootNoSearchRes.list).toHaveLength(10);
      expect(dominantRootNoSearchPlans).toHaveLength(1);
      expect(dominantRootNoSearchPlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_parent_del_id\)\s*\|/
      );
      expect(dominantRootNoSearchPlans[0]).not.toMatch(/TABLE FULL SCAN|TOP-N SORT/i);

      const dominantScopedIds = [dominantRows[0]!._id, dominantRows[1]!._id];
      for (const offset of [0, 1]) {
        let dominantScopedSearchRes: { list: Array<{ _id: string }>; total: number } = {
          list: [],
          total: 0
        };
        const dominantScopedSearchPlans = await explainNonTx(async () => {
          dominantScopedSearchRes = await repo.findListPage({
            filter: {
              ...pinnedSearchFilter,
              appIds: dominantScopedIds
            },
            pinnedFirst: true,
            offset,
            limit: 1
          });
        });
        expect(dominantScopedSearchRes.total).toBe(2);
        expect(dominantScopedSearchRes.list.map((item) => item._id)).toEqual([
          dominantScopedIds[offset]!
        ]);
        expect(dominantScopedSearchPlans).toHaveLength(1);
        expect(dominantScopedSearchPlans[0]).toMatch(
          /TABLE (?:GET|RANGE SCAN)\s*\|\s*apps(?:\(PRIMARY\))?\s*\|/
        );
        expect(dominantScopedSearchPlans[0]).not.toMatch(
          /TABLE FULL SCAN|fg_app_team_parent_del_id|fg_app_team_del_pub_id|fg_app_team_pin_sort_id/i
        );
      }

      // 常见类型（types=['simple']）、主要创建者（tmbIds=[dominantTmbId]，占 3,078/3,600）、大集合 allowedIds（650 & 1,250 走 JSON_TABLE）
      // 与 0 / 1 / 3 / 650 / 1,250 个目录集合在首页与第 2 页的 EXPLAIN 与结果精确核验（c 与 p 均零全表扫描）
      const dominantSimpleTargetRows = dominantRows
        .slice(0, 230)
        .filter((row) => row.type === AppTypeEnum.simple);
      const expectedSimplePinnedIds = sortDominantExpectedIds(dominantSimpleTargetRows, true);
      const expectedSimpleUnpinnedIds = sortDominantExpectedIds(dominantSimpleTargetRows, false);
      const simpleSearchFilter = {
        teamId: dominantTeamId,
        types: [AppTypeEnum.simple],
        excludeHidden: false,
        searchKey: 'Target',
        parentScope: { kind: 'rootOrParentIds' as const, parentIds: [] as string[] }
      };
      for (const offset of [0, 10]) {
        for (let runIdx = 0; runIdx < 3; runIdx += 1) {
          let pageRes: { list: Array<{ _id: string }>; total: number } = { list: [], total: 0 };
          const plans = await explainNonTx(async () => {
            pageRes = await repo.findListPage({
              filter: simpleSearchFilter,
              pinnedFirst: true,
              offset,
              limit: 10
            });
          });
          expect(pageRes.total).toBe(dominantSimpleTargetRows.length);
          expect(pageRes.list.map((item) => item._id)).toEqual(
            expectedSimplePinnedIds.slice(offset, offset + 10)
          );
          expect(plans).toHaveLength(1);
          expect(plans[0]).toMatch(/TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_type_del_id\)\s*\|/);
          expect(plans[0]).toMatch(
            /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_pin_sort_id,Reverse\)\s*\|/
          );
          expect(plans[0]).not.toMatch(/TABLE FULL SCAN|TOP-N SORT/i);
        }

        let unpinnedRes: { list: Array<{ _id: string }>; total: number } = { list: [], total: 0 };
        const unpinnedPlans = await explainNonTx(async () => {
          unpinnedRes = await repo.findListPage({
            filter: simpleSearchFilter,
            pinnedFirst: false,
            offset,
            limit: 10
          });
        });
        expect(unpinnedRes.total).toBe(dominantSimpleTargetRows.length);
        expect(unpinnedRes.list.map((item) => item._id)).toEqual(
          expectedSimpleUnpinnedIds.slice(offset, offset + 10)
        );
        expect(unpinnedPlans).toHaveLength(2);
        expect(unpinnedPlans[0]).toMatch(
          /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_type_del_id\)\s*\|/
        );
        expect(unpinnedPlans[1]).toMatch(
          /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_update_id,Reverse\)\s*\|/
        );
      }

      const dominantOwnerTargetRows = dominantRows
        .slice(0, 230)
        .filter((row) => row.tmb_id === dominantTmbId);
      expect(dominantOwnerTargetRows).toHaveLength(190);
      const expectedOwnerPinnedIds = sortDominantExpectedIds(dominantOwnerTargetRows, true);
      const expectedOwnerUnpinnedIds = sortDominantExpectedIds(dominantOwnerTargetRows, false);
      const ownerSearchFilter = {
        ...pinnedSearchFilter,
        tmbIds: [dominantTmbId]
      };
      for (const offset of [0, 10]) {
        for (let runIdx = 0; runIdx < 3; runIdx += 1) {
          let pageRes: { list: Array<{ _id: string }>; total: number } = { list: [], total: 0 };
          const plans = await explainNonTx(async () => {
            pageRes = await repo.findListPage({
              filter: ownerSearchFilter,
              pinnedFirst: true,
              offset,
              limit: 10
            });
          });
          expect(pageRes.total).toBe(190);
          expect(pageRes.list.map((item) => item._id)).toEqual(
            expectedOwnerPinnedIds.slice(offset, offset + 10)
          );
          expect(plans).toHaveLength(1);
          expect(plans[0]).toMatch(/TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_tmb_id\)\s*\|/);
          expect(plans[0]).toMatch(
            /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_pin_sort_id,Reverse\)\s*\|/
          );
          expect(plans[0]).not.toMatch(/TABLE FULL SCAN|TOP-N SORT/i);
        }

        let unpinnedRes: { list: Array<{ _id: string }>; total: number } = { list: [], total: 0 };
        const unpinnedPlans = await explainNonTx(async () => {
          unpinnedRes = await repo.findListPage({
            filter: ownerSearchFilter,
            pinnedFirst: false,
            offset,
            limit: 10
          });
        });
        expect(unpinnedRes.total).toBe(190);
        expect(unpinnedRes.list.map((item) => item._id)).toEqual(
          expectedOwnerUnpinnedIds.slice(offset, offset + 10)
        );
        expect(unpinnedPlans).toHaveLength(2);
        expect(unpinnedPlans[0]).toMatch(/TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_tmb_id\)\s*\|/);
        expect(unpinnedPlans[1]).toMatch(
          /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_update_id,Reverse\)\s*\|/
        );
      }

      // 大集合 allowedIds（650 与 1,250 均命中 230 条，走 JSON_TABLE）下 c 与 p 首页/第 2 页均走团队前缀索引且零全表扫
      const expectedDominantTargetUnpinnedIds = sortDominantExpectedIds(
        dominantRows.slice(0, 230),
        false
      );
      for (const allowedSize of [650, 1_250]) {
        const largeAllowedIds = dominantRows.slice(0, allowedSize).map((row) => row._id);
        for (const offset of [0, 10]) {
          for (let runIdx = 0; runIdx < 3; runIdx += 1) {
            let pageRes: { list: Array<{ _id: string }>; total: number } = { list: [], total: 0 };
            const plans = await explainNonTx(async () => {
              pageRes = await repo.findListPage({
                filter: {
                  ...pinnedSearchFilter,
                  allowedIds: largeAllowedIds
                },
                pinnedFirst: true,
                offset,
                limit: 10
              });
            });
            expect(pageRes.total).toBe(230);
            expect(pageRes.list.map((item) => item._id)).toEqual(
              expectedDominantTargetPinnedIds.slice(offset, offset + 10)
            );
            expect(plans).toHaveLength(1);
            expect(plans[0]).toMatch(
              /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_parent_del_id\)\s*\|/
            );
            expect(plans[0]).toMatch(
              /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_pin_sort_id,Reverse\)\s*\|/
            );
            expect(plans[0]).not.toMatch(/TABLE FULL SCAN/i);
          }

          if (allowedSize === 1_250) {
            let unpinnedRes: { list: Array<{ _id: string }>; total: number } = {
              list: [],
              total: 0
            };
            const unpinnedPlans = await explainNonTx(async () => {
              unpinnedRes = await repo.findListPage({
                filter: {
                  ...pinnedSearchFilter,
                  allowedIds: largeAllowedIds
                },
                pinnedFirst: false,
                offset,
                limit: 10
              });
            });
            expect(unpinnedRes.total).toBe(230);
            expect(unpinnedRes.list.map((item) => item._id)).toEqual(
              expectedDominantTargetUnpinnedIds.slice(offset, offset + 10)
            );
            expect(unpinnedPlans).toHaveLength(2);
            expect(unpinnedPlans[0]).toMatch(
              /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_parent_del_id\)\s*\|/
            );
            expect(unpinnedPlans[1]).toMatch(
              /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_update_id,Reverse\)\s*\|/
            );
            expect(unpinnedPlans.join('\n')).not.toMatch(/TABLE FULL SCAN/i);
          }
        }
      }

      // 1 / 3 / 650 / 1,250 个目录集合（rootOrParentIds 与大集合 parentIds，均命中真实入库子目录行）首页/第 2 页 c 与 p 均零全表扫
      for (const folderCount of [1, 3, 650, 1_250]) {
        const folderSlice = probeFolderIds.slice(0, folderCount);
        const folderSet = new Set(folderSlice);
        const expectedFolderScopePinnedIds = sortDominantExpectedIds(
          dominantRows.filter(
            (row) =>
              row.team_id === dominantTeamId &&
              row.type !== AppTypeEnum.hidden &&
              row.name.startsWith('Target-') &&
              (row.parent_id === null || folderSet.has(row.parent_id))
          ),
          true
        );
        const expectedCountIdx =
          folderCount > 450 ? 'fg_app_team_del_pub_id' : 'fg_app_team_parent_del_id';
        for (const offset of [0, 10]) {
          let folderPageRes: { list: Array<{ _id: string }>; total: number } = {
            list: [],
            total: 0
          };
          const folderPlans = await explainNonTx(async () => {
            folderPageRes = await repo.findListPage({
              filter: {
                teamId: dominantTeamId,
                searchKey: 'Target',
                excludeHidden: true,
                parentScope: { kind: 'rootOrParentIds', parentIds: folderSlice }
              },
              pinnedFirst: true,
              offset,
              limit: 10
            });
          });
          expect(folderPageRes.total).toBe(expectedFolderScopePinnedIds.length);
          expect(folderPageRes.list.map((item) => item._id)).toEqual(
            expectedFolderScopePinnedIds.slice(offset, offset + 10)
          );
          expect(folderPlans).toHaveLength(1);
          expect(folderPlans[0]).toContain(expectedCountIdx);
          expect(folderPlans[0]).toContain('fg_app_team_pin_sort_id');
          expect(folderPlans[0]).not.toMatch(/TABLE FULL SCAN/i);
        }
      }

      const expectedParentOnlyPinnedIds = sortDominantExpectedIds(
        dominantRows.filter(
          (row) =>
            row.team_id === dominantTeamId &&
            row.type !== AppTypeEnum.hidden &&
            row.parent_id !== null &&
            row.name.startsWith('Target-')
        ),
        true
      );
      expect(expectedParentOnlyPinnedIds).toHaveLength(20);
      for (const folderCount of [650, 1_250]) {
        for (const offset of [0, 10]) {
          let parentOnlyRes: { list: Array<{ _id: string }>; total: number } = {
            list: [],
            total: 0
          };
          const parentOnlyPlans = await explainNonTx(async () => {
            parentOnlyRes = await repo.findListPage({
              filter: {
                teamId: dominantTeamId,
                searchKey: 'Target',
                excludeHidden: true,
                parentScope: {
                  kind: 'parentIds',
                  parentIds: probeFolderIds.slice(0, folderCount)
                }
              },
              pinnedFirst: true,
              offset,
              limit: 10
            });
          });
          expect(parentOnlyRes.total).toBe(20);
          expect(parentOnlyRes.list.map((item) => item._id)).toEqual(
            expectedParentOnlyPinnedIds.slice(offset, offset + 10)
          );
          expect(parentOnlyPlans).toHaveLength(1);
          expect(parentOnlyPlans[0]).toContain('fg_app_team_del_pub_id');
          expect(parentOnlyPlans[0]).toContain('fg_app_team_pin_sort_id');
          expect(parentOnlyPlans[0]).not.toMatch(/TABLE FULL SCAN/i);
        }
      }

      // 对称核验：非默认排序（pinnedFirst + createTimeAsc）、SeekDB 1,000 项 IN 改写边界（allowedIds=1,000 与 1,250）及无 limit findList 均零全表扫
      const expectedCreateSortPinnedIds = [...dominantRows.slice(0, 230)]
        .sort((left, right) => {
          const pinDiff = (right.is_pinned === 1 ? 1 : 0) - (left.is_pinned === 1 ? 1 : 0);
          if (pinDiff !== 0) return pinDiff;
          const timeDiff = left.create_time.getTime() - right.create_time.getTime();
          return timeDiff !== 0
            ? timeDiff
            : right._id > left._id
              ? 1
              : right._id < left._id
                ? -1
                : 0;
        })
        .map((row) => row._id);
      let dominantCreateSortRes: { list: Array<{ _id: string }>; total: number } = {
        list: [],
        total: 0
      };
      const dominantCreateSortPlans = await explainNonTx(async () => {
        dominantCreateSortRes = await repo.findListPage({
          filter: pinnedSearchFilter,
          sort: AppListSortEnum.createTimeAsc,
          pinnedFirst: true,
          offset: 0,
          limit: 10
        });
      });
      expect(dominantCreateSortRes.total).toBe(230);
      expect(dominantCreateSortRes.list.map((item) => item._id)).toEqual(
        expectedCreateSortPinnedIds.slice(0, 10)
      );
      expect(dominantCreateSortPlans).toHaveLength(1);
      expect(dominantCreateSortPlans[0]).toContain('fg_app_team_pin_sort_id');
      expect(dominantCreateSortPlans[0]).not.toMatch(/TABLE FULL SCAN/i);

      for (const largeSize of [1_000, 1_250]) {
        const largeAllowedIds = dominantRows.slice(0, largeSize).map((row) => row._id);
        let dominantTreeLinks: Array<{ _id: string }> = [];
        const dominantTreePlans = await explainNonTx(async () => {
          dominantTreeLinks = await repo.listTreeLinksForFilter({
            filter: {
              teamId: dominantTeamId,
              allowedIds: largeAllowedIds,
              excludeHidden: true,
              parentScope: { kind: 'rootOnly' }
            }
          });
        });
        expect(dominantTreeLinks).toHaveLength(largeSize);
        expect(dominantTreePlans[0]).toMatch(
          /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_parent_del_id\)\s*\|/
        );
        expect(dominantTreePlans[0]).not.toMatch(/TABLE FULL SCAN/i);
      }

      // SeekDB 1,000 项原生 IN -> VALUES_TABLE 悬崖回归：allowedIds=1,000（无 searchKey、pinnedFirst=false）首页与第 2 页均切 JSON_TABLE 并走团队前缀索引零全扫
      const allowedIds1000 = dominantRows.slice(0, 1_000).map((row) => row._id);
      const expectedAllowed1000UnpinnedIds = sortDominantExpectedIds(
        dominantRows.slice(0, 1_000),
        false
      );
      for (const offset of [0, 10]) {
        let allowed1000PageRes: { list: Array<{ _id: string }>; total: number } = {
          list: [],
          total: 0
        };
        const allowed1000PagePlans = await explainNonTx(async () => {
          allowed1000PageRes = await repo.findListPage({
            filter: {
              teamId: dominantTeamId,
              allowedIds: allowedIds1000,
              excludeHidden: true,
              parentScope: { kind: 'rootOnly' }
            },
            pinnedFirst: false,
            offset,
            limit: 10
          });
        });
        expect(allowed1000PageRes.total).toBe(1_000);
        expect(allowed1000PageRes.list.map((item) => item._id)).toEqual(
          expectedAllowed1000UnpinnedIds.slice(offset, offset + 10)
        );
        expect(allowed1000PagePlans).toHaveLength(2);
        expect(allowed1000PagePlans[0]).toMatch(
          /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_parent_del_id\)\s*\|/
        );
        expect(allowed1000PagePlans[1]).toMatch(
          /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_update_id,Reverse\)\s*\|/
        );
        expect(allowed1000PagePlans.join('\n')).not.toMatch(/TABLE FULL SCAN/i);
      }

      let dominantFindListRows: Array<{ _id: string }> = [];
      const dominantFindListPlans = await explainNonTx(async () => {
        dominantFindListRows = await repo.findList({
          filter: simpleSearchFilter,
          pinnedFirst: true
        });
      });
      expect(dominantFindListRows.map((row) => row._id)).toEqual(expectedSimplePinnedIds);
      expect(dominantFindListPlans[0]).toMatch(
        /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_pin_sort_id,Reverse\)\s*\|/
      );
      expect(dominantFindListPlans[0]).not.toMatch(/TABLE FULL SCAN/i);

      // 11. 高工具占比多租户噪声回归（4,106 行 apps + 500 行 app_ancestors + 534 行 app_model_issues + 三表 ANALYZE TABLE）：
      // 大团队 workflowTool 占全表 34%（1,400 行）与中占比团队占 15%（600 行）下，
      // listModelIssueCandidates({ category: 'tool' }) 均须固定命中租户前缀索引 fg_app_team_type_del_id，
      // 严禁退化为 TABLE FULL SCAN | apps 或跨租户全局索引 fg_app_type_update_id，同时保证排序与过滤语义严格一致。
      await obDb.deleteFrom(AppModelIssueTableName).execute();
      await obDb.deleteFrom(AppAncestorTableName).execute();
      await obDb.deleteFrom(AppTableName).execute();

      const highToolTeamId = createEntityId();
      const midToolTeamId = createEntityId();
      const toolSkewTmbId = createEntityId();
      const highToolFolderId = createEntityId();
      const midToolFolderId = createEntityId();
      const toolTieTime = new Date('2026-12-03T12:00:00.000Z');
      const deletedToolTime = new Date('2026-12-03T08:00:00.000Z');
      const toolSkewFixture = Array.from({ length: 4_106 }, (_, i) => {
        // [0, 1400): highToolTeamId 的 1,400 条 workflowTool（占 34.1%），含活跃有效异常（含同时间戳决胜）、[]/{}/NULL 与软删噪声
        if (i < 1_400) {
          const isActiveIssue = i < 24;
          const isDeletedIssue = i >= 24 && i < 64;
          const issues: Array<{ modelId: string; status: 'disabled' }> | null =
            isActiveIssue || isDeletedIssue
              ? [{ modelId: `high-tool-model-${i}`, status: 'disabled' as const }]
              : null;
          const modelIssuesJson =
            issues !== null ? JSON.stringify(issues) : i === 64 ? '[]' : i === 65 ? '{}' : null;
          const ancestorIds = i >= 100 && i < 250 ? [highToolFolderId] : [];
          return {
            issues,
            ancestorIds,
            row: {
              _id: createEntityId(),
              parent_id: ancestorIds[0] ?? null,
              ancestor_ids: ancestorIds.length > 0 ? JSON.stringify(ancestorIds) : null,
              team_id: highToolTeamId,
              tmb_id: toolSkewTmbId,
              name: `high-tool-${i}`,
              type: AppTypeEnum.workflowTool,
              update_time:
                i < 4
                  ? toolTieTime
                  : new Date(Date.UTC(2026, 11, 3, 0, Math.floor(i / 60), i % 60)),
              create_time: new Date(Date.UTC(2026, 11, 3, 0, Math.floor(i / 60), i % 60)),
              published_version_id: null,
              model_issues_json: modelIssuesJson,
              is_pinned: 0,
              pinned_at: null,
              delete_time: isDeletedIssue ? deletedToolTime : null
            }
          };
        }
        // [1400, 1420): highToolTeamId 的非工具（simple）异常行，验证 tool 分支不误命中 agent
        if (i < 1_420) {
          const issues: Array<{ modelId: string; status: 'disabled' }> = [
            { modelId: `high-simple-model-${i}`, status: 'disabled' as const }
          ];
          return {
            issues,
            ancestorIds: [] as string[],
            row: {
              _id: createEntityId(),
              parent_id: null,
              ancestor_ids: null,
              team_id: highToolTeamId,
              tmb_id: toolSkewTmbId,
              name: `high-team-simple-${i}`,
              type: AppTypeEnum.simple,
              update_time: new Date(Date.UTC(2026, 11, 3, 1, 0, i - 1_400)),
              create_time: new Date(Date.UTC(2026, 11, 3, 1, 0, i - 1_400)),
              published_version_id: null,
              model_issues_json: JSON.stringify(issues),
              is_pinned: 0,
              pinned_at: null,
              delete_time: null
            }
          };
        }
        // [1420, 2020): midToolTeamId 的 600 条 workflowTool（占 14.6%），含活跃有效异常、[]/{}/NULL 与软删噪声
        if (i < 2_020) {
          const offset = i - 1_420;
          const isActiveIssue = offset < 12;
          const isDeletedIssue = offset >= 12 && offset < 32;
          const issues: Array<{ modelId: string; status: 'disabled' }> | null =
            isActiveIssue || isDeletedIssue
              ? [{ modelId: `mid-tool-model-${offset}`, status: 'disabled' as const }]
              : null;
          const modelIssuesJson =
            issues !== null
              ? JSON.stringify(issues)
              : offset === 32
                ? '[]'
                : offset === 33
                  ? '{}'
                  : null;
          const ancestorIds = offset >= 50 && offset < 150 ? [midToolFolderId] : [];
          return {
            issues,
            ancestorIds,
            row: {
              _id: createEntityId(),
              parent_id: ancestorIds[0] ?? null,
              ancestor_ids: ancestorIds.length > 0 ? JSON.stringify(ancestorIds) : null,
              team_id: midToolTeamId,
              tmb_id: toolSkewTmbId,
              name: `mid-tool-${offset}`,
              type: AppTypeEnum.workflowTool,
              update_time:
                offset < 3
                  ? toolTieTime
                  : new Date(Date.UTC(2026, 11, 3, 2, Math.floor(offset / 60), offset % 60)),
              create_time: new Date(Date.UTC(2026, 11, 3, 2, Math.floor(offset / 60), offset % 60)),
              published_version_id: null,
              model_issues_json: modelIssuesJson,
              is_pinned: 0,
              pinned_at: null,
              delete_time: isDeletedIssue ? deletedToolTime : null
            }
          };
        }
        // [2020, 4106): 跨租户噪声行（混合 folder/simple 与跨团队活跃/软删 workflowTool）
        const isOtherTool = i % 5 === 0;
        const isOtherFolder = !isOtherTool && i % 5 === 1;
        const isOtherDeleted = isOtherTool && i % 10 === 0;
        const issues: Array<{ modelId: string; status: 'disabled' }> | null = isOtherTool
          ? [{ modelId: `other-tool-model-${i}`, status: 'disabled' as const }]
          : null;
        const ancestorIds = i < 2_270 ? [createEntityId()] : [];
        return {
          issues,
          ancestorIds,
          row: {
            _id: createEntityId(),
            parent_id: ancestorIds[0] ?? null,
            ancestor_ids: ancestorIds.length > 0 ? JSON.stringify(ancestorIds) : null,
            team_id: createEntityId(),
            tmb_id: createEntityId(),
            name: `tool-noise-${i}`,
            type: isOtherTool
              ? AppTypeEnum.workflowTool
              : isOtherFolder
                ? AppTypeEnum.folder
                : AppTypeEnum.simple,
            update_time: new Date(Date.UTC(2026, 11, 2, 0, Math.floor(i / 60), i % 60)),
            create_time: new Date(Date.UTC(2026, 11, 2, 0, Math.floor(i / 60), i % 60)),
            published_version_id: null,
            model_issues_json: issues !== null ? JSON.stringify(issues) : null,
            is_pinned: 0,
            pinned_at: null,
            delete_time: isOtherDeleted ? deletedToolTime : null
          }
        };
      });
      const toolSkewRows = toolSkewFixture.map((item) => item.row);
      for (let offset = 0; offset < toolSkewRows.length; offset += 500) {
        await obDb
          .insertInto(AppTableName)
          .values(toolSkewRows.slice(offset, offset + 500))
          .execute();
      }
      const toolSkewAncestorRows = toolSkewFixture.flatMap((item) =>
        item.ancestorIds.map((ancestorId, depth) => ({
          app_id: item.row._id,
          team_id: item.row.team_id,
          type: item.row.type,
          ancestor_id: ancestorId,
          depth
        }))
      );
      expect(toolSkewAncestorRows).toHaveLength(500);
      for (let offset = 0; offset < toolSkewAncestorRows.length; offset += 500) {
        await obDb
          .insertInto(AppAncestorTableName)
          .values(toolSkewAncestorRows.slice(offset, offset + 500))
          .execute();
      }
      const toolSkewIssueRows = toolSkewFixture.flatMap((item) =>
        (item.issues ?? []).map((issue, seq) => ({
          app_id: item.row._id,
          seq,
          model_id: issue.modelId,
          status: issue.status,
          model_type: null
        }))
      );
      expect(toolSkewIssueRows).toHaveLength(534);
      for (let offset = 0; offset < toolSkewIssueRows.length; offset += 500) {
        await obDb
          .insertInto(AppModelIssueTableName)
          .values(toolSkewIssueRows.slice(offset, offset + 500))
          .execute();
      }
      await sql.raw(`ANALYZE TABLE \`${AppTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppAncestorTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppModelIssueTableName}\``).execute(obDb);

      const sortToolCandidates = (rows: typeof toolSkewRows) =>
        [...rows]
          .sort((left, right) => {
            const timeDiff = right.update_time.getTime() - left.update_time.getTime();
            return timeDiff !== 0
              ? timeDiff
              : right._id > left._id
                ? 1
                : right._id < left._id
                  ? -1
                  : 0;
          })
          .map((row) => row._id);

      const expectedHighToolIds = sortToolCandidates(toolSkewRows.slice(0, 24));
      const expectedMidToolIds = sortToolCandidates(toolSkewRows.slice(1_420, 1_432));

      for (const [label, targetTeamId, expectedIds] of [
        ['34% dominant workflowTool', highToolTeamId, expectedHighToolIds],
        ['15% medium workflowTool', midToolTeamId, expectedMidToolIds]
      ] as const) {
        for (let runIdx = 0; runIdx < 3; runIdx += 1) {
          let skewToolCandidates: Array<{ _id: string }> = [];
          const skewToolPlans = await explainNonTx(async () => {
            skewToolCandidates = await repo.listModelIssueCandidates({
              teamId: targetTeamId,
              category: 'tool'
            });
          });
          expect(
            skewToolCandidates.map((row) => row._id),
            label
          ).toEqual(expectedIds);
          expect(skewToolPlans[0], label).toMatch(
            /TABLE RANGE SCAN\s*\|\s*apps\(fg_app_team_type_del_id\)\s*\|/
          );
          expect(skewToolPlans[0], label).not.toMatch(/TABLE FULL SCAN|fg_app_type_update_id/i);
        }
      }
    } finally {
      await harness.close();
    }
  }, 240_000);
});
