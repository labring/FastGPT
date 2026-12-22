import { mongo, Types, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppListSortEnum, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { getDbRuntime } from '../../../../db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  AppCollectionName,
  appMongoCollection,
  type AppMongoDoc
} from '../../../../db/repos/app/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [appMongoCollection]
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
    expect(await repo.listFolderStructureChildren({ teamId, parentId: targetFolder._id })).toEqual([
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
    expect(auditRows.find((r) => r._id === legacyAuditStringDeleteId.toHexString())).toMatchObject({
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

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting foreign OceanBase tx on first line', async () => {
    const teamId = createEntityId();
    const appId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(AppRepoToken).findById({ id: appId }),
        () => injectRepo(AppRepoToken).count({ teamId }),
        () =>
          injectRepo(AppRepoToken).markDeleted({
            teamId,
            appIds: [appId],
            deleteTime: new Date()
          })
      ],
      expectedMessagePattern: /OceanBase AppRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [appMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(AppRepoToken);
        const tmbId = createEntityId();
        const created = await runInTransaction(
          (tx) =>
            repo.create({
              data: { teamId, tmbId, name: 'Hybrid App', type: AppTypeEnum.simple },
              tx
            }),
          { repos: [AppRepoToken] }
        );
        expect(created.name).toBe('Hybrid App');

        // 首行 readOpts/txOpts 必须立即拒绝外方言 OceanBase tx
        await assertRejectsOceanBaseTx((obTx) => repo.findById({ id: 'invalid', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findActiveIdsByTeamAndIds({ teamId: 'invalid', ids: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findList({
            filter: { teamId: 'invalid' },
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.count({ teamId: 'invalid', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listModelIssueCandidates({ teamId: 'invalid', category: 'agent', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updateModelIssuesIfCurrent({
            expected: { _id: appId, teamId, publishedVersionId: undefined },
            patch: { handledModelIds: [], issues: [] },
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updatePin({ teamId: 'invalid', appId: 'invalid', isPinned: true, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.deleteById({ id: 'invalid', tx: obTx }));
        await assertRejectsOceanBaseTx(async (obTx) => {
          for await (const _ of repo.iterateTeamPublishedVersionIds({
            teamId: 'invalid',
            tx: obTx
          })) {
            // unreachable
          }
        });
      }
    });
  }, 60_000);
});
