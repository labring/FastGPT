import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { MongoDeleteResult, ClientSession, Model } from '../../common/mongo';
import type {
  CollaboratorIdType,
  CollaboratorItemType
} from '@fastgpt/global/support/permission/collaborator';
import {
  bridgeClientSessionToDbSession,
  bridgeDbSessionToClientSession,
  mongoSessionRun
} from '../../common/mongo/sessionRun';
import type { SyncChildrenPermissionResourceType } from './inheritPermission';
import {
  resourcePermissionRepo,
  type ResourcePermissionPatch
} from './repository/resourcePermissionRepo';
import {
  createInheritedResourceCollaboratorCalculator,
  calculateInheritedResourceCollaborators,
  mergeResourceCollaborators,
  shouldInheritResourcePermission,
  toInheritedCollaborators
} from './resourcePermissionPolicy';
import {
  checkRoleUpdateConflict,
  getCollaboratorId
} from '@fastgpt/global/support/permission/utils';

type ResourceModel = Model<any>;

/** 读取团队内某类资源的完整 ACL，供列表和运行时工具复用。 */
export const getResourcePermissionsByTeam = resourcePermissionRepo.findByTeam;

/** 查询指定资源的 ACL，用于只格式化分页结果中的当前页资源。 */
export const getResourcePermissionsByResourceIds = resourcePermissionRepo.findByResourceIds;

/** 查询成员拥有指定有效权限的资源标识，支持 resourceId 和 resourceName 两类资源。 */
export const findResourceKeysByCollaboratorsPermission =
  resourcePermissionRepo.findResourceKeysByCollaboratorsPermission;

/** 替换团队 ACL，兼容历史团队行的 resourceId 缺失或为 null。 */
export const replaceTeamCollaborators = async ({
  teamId,
  collaborators,
  session
}: {
  teamId: string;
  collaborators: CollaboratorItemType[];
  session?: ClientSession;
}) => {
  const fn = (activeSession: ClientSession) =>
    resourcePermissionRepo.replaceTeam({ teamId, collaborators, session: activeSession });
  return session ? fn(session) : mongoSessionRun(fn);
};

/** 更新团队中的单个成员、组织或用户组权限。 */
export const updateTeamCollaborator = async ({
  teamId,
  collaborator,
  permission,
  session
}: {
  teamId: string;
  collaborator: CollaboratorIdType;
  permission: number;
  session?: ClientSession;
}) => {
  const fn = (activeSession: ClientSession) =>
    resourcePermissionRepo.updateCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.team,
      collaborator,
      permission,
      session: activeSession
    });
  return session ? fn(session) : mongoSessionRun(fn);
};

/** 为多个资源授予同一协作者权限，常用于 owner 转移后的资源补权。 */
export const grantCollaboratorOnResources = async (props: {
  teamId: string;
  resourceTypes: PerResourceTypeEnum[];
  resourceIds: string[];
  collaborator: CollaboratorIdType;
  permission: number;
  session?: ClientSession;
  tx?: DbSession;
}) => {
  if (props.tx || props.session) {
    return resourcePermissionRepo.grantCollaboratorOnResources(props);
  }
  return mongoSessionRun((activeSession) =>
    resourcePermissionRepo.grantCollaboratorOnResources({ ...props, session: activeSession })
  );
};

/** 按 `_id` 升序稳定游标分页读取协作者在团队内某类资源上实际持有的 ACL 标识。 */
export const findCollaboratorResourcePage = resourcePermissionRepo.findCollaboratorResourcePage;

/** 删除成员、组织或用户组在团队及资源上的 ACL。 */
export const deleteCollaboratorPermissions = async ({
  teamId,
  collaborator,
  resourceType,
  excludeResourceType,
  resourceIds,
  session,
  tx
}: {
  teamId?: string;
  collaborator: CollaboratorIdType;
  resourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
  excludeResourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
  resourceIds?: string[];
  session?: ClientSession;
  tx?: DbSession;
}): Promise<MongoDeleteResult> => {
  if (tx || session) {
    return resourcePermissionRepo.deleteCollaborator({
      teamId,
      collaborator,
      resourceType,
      excludeResourceType,
      resourceIds,
      session,
      tx
    });
  }
  return mongoSessionRun((activeSession) =>
    resourcePermissionRepo.deleteCollaborator({
      teamId,
      collaborator,
      resourceType,
      excludeResourceType,
      resourceIds,
      session: activeSession
    })
  );
};

/** 转移成员 ACL，同一资源已有目标成员或继承权限时按位合并且不降级。 */
export const transferTmbPermissions = async (props: {
  teamId: string;
  oldTmbId: string;
  newTmbId: string;
  resourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
  resourceIds?: string[];
  newTmbInheritedCollaborators?: CollaboratorIdType[];
  session?: ClientSession;
  tx?: DbSession;
}) => {
  if (props.tx || props.session) {
    return resourcePermissionRepo.transferTmbPermissions(props);
  }
  return mongoSessionRun((activeSession) =>
    resourcePermissionRepo.transferTmbPermissions({ ...props, session: activeSession })
  );
};

/** 根据组织同步结果迁移 ACL，目标组织冲突时按位合并权限位。 */
export const migrateOrgPermissions = async (props: {
  teamId: string;
  orgIdMap: Map<string, string | undefined>;
  session?: ClientSession;
}) => {
  const fn = (activeSession: ClientSession) =>
    resourcePermissionRepo.migrateOrgPermissions({ ...props, session: activeSession });
  return props.session ? fn(props.session) : mongoSessionRun(fn);
};

/** 创建资源的完整 ACL：父级快照作为继承部分，创建者作为子级 owner。 */
export const createResourcePermissions = async ({
  resource,
  resourceType,
  tmbId,
  parentResourceType,
  parentResourceId,
  session
}: {
  resource: SyncChildrenPermissionResourceType;
  resourceType: PerResourceTypeEnum;
  tmbId: string;
  /** 跨类型父级覆盖（根 collection → dataset）。缺省时父级 = resource.parentId（同类型）。 */
  parentResourceType?: PerResourceTypeEnum;
  parentResourceId?: string;
  session: ClientSession;
}) => {
  const parentCollaborators =
    (parentResourceId ?? resource.parentId) &&
    shouldInheritResourcePermission(resource.inheritPermission)
      ? await resourcePermissionRepo.findByResource({
          teamId: resource.teamId,
          resourceType: parentResourceType ?? resourceType,
          resourceId: String(parentResourceId ?? resource.parentId),
          session
        })
      : [];

  const collaborators = mergeResourceCollaborators({
    parentCollaborators,
    childCollaborators: [{ tmbId, permission: OwnerRoleVal }]
  });

  await resourcePermissionRepo.replaceResource({
    teamId: resource.teamId,
    resourceType,
    resourceId: String(resource._id),
    collaborators,
    session
  });
};

/**
 * 按资源树传播父级 ACL。只处理启用继承的分支，
 * 这样取消继承的节点及其独立子树都不会被父级更新覆盖。
 * `stopResourceIds` 用于批量移动：停止节点已有按自身新父级算出的 ACL，不能沿用祖先的传播结果覆盖它。
 */
export type ResourceTreePermissionDescendant = Pick<
  SyncChildrenPermissionResourceType,
  '_id' | 'parentId' | 'inheritPermission'
>;

/** 资源树权限同步端口（DB 无关）：由已迁移领域仓储注入，替代裸 Mongoose `Model`。 */
export type ResourceTreePermissionAdapter = {
  /** 按层读取指定父节点列表的直接子节点（最小树字段）。 */
  findDirectChildren: (params: {
    teamId: string;
    datasetId?: string;
    parentIds: string[];
    tx?: DbSession;
  }) => Promise<ResourceTreePermissionDescendant[]>;
  /** 仅 Collection 资源树在根未携带 `datasetId` 时回查所属知识库 ID。 */
  findCollectionDatasetId?: (params: {
    teamId: string;
    collectionId: string;
    tx?: DbSession;
  }) => Promise<string | undefined>;
  /** 更新目标资源的 `inheritPermission` 继承开关（协作者冲突断继承 / 恢复继承时调用）。 */
  setInheritPermission?: (params: {
    teamId: string;
    resourceId: string;
    inheritPermission: boolean;
    tx?: DbSession;
  }) => Promise<void>;
};

/** 支持写回 `inheritPermission` 的资源树权限端口（`updateResourceCollaborators` / `resumeResourcePermissionInheritance` 使用）。 */
export type WritableResourceTreePermissionAdapter = ResourceTreePermissionAdapter & {
  setInheritPermission: NonNullable<ResourceTreePermissionAdapter['setInheritPermission']>;
};

/** 过渡期二选一来源：新调用方注入 `resourceTreeAdapter`，未迁资源暂保留 `resourceModel` 兼容重载。 */
export type ResourceTreePermissionSource =
  | {
      resourceTreeAdapter: ResourceTreePermissionAdapter;
      resourceModel?: never;
    }
  | {
      /** 存量调用方透传的裸 Model；待 App/Skill/Dataset/Collection 全部迁入 DAL 后移除。 */
      resourceModel: ResourceModel;
      resourceTreeAdapter?: never;
    };

export type WritableResourceTreePermissionSource =
  | {
      resourceTreeAdapter: WritableResourceTreePermissionAdapter;
      resourceModel?: never;
    }
  | {
      /** 存量调用方透传的裸 Model；待 App/Skill/Dataset/Collection 全部迁入 DAL 后移除。 */
      resourceModel: ResourceModel;
      resourceTreeAdapter?: never;
    };

/**
 * 权限树多步写入的必填事务会话契约：要求调用方处于外层事务中，至少传入 `session` 或 `tx` 之一，
 * 同时传入时必须指向同一底层会话。
 */
export type RequiredPermissionSession =
  | {
      session: ClientSession;
      tx?: DbSession;
    }
  | {
      session?: ClientSession;
      tx: DbSession;
    };

/** 统一归一化双会话入口：禁止同时传入不同底层会话的 `session` 与 `tx`，并在早退分支前完成校验。 */
const normalizePermissionSession = ({
  session,
  tx,
  operationName
}: {
  session?: ClientSession | null;
  tx?: DbSession;
  operationName: string;
}): {
  effectiveSession?: ClientSession;
  effectiveTx?: DbSession;
} => {
  const normalizedSession = session ?? undefined;
  const bridgedClientSession = bridgeDbSessionToClientSession(tx, 'main');
  if (
    normalizedSession !== undefined &&
    tx !== undefined &&
    normalizedSession !== bridgedClientSession
  ) {
    throw new DbConfigurationError(
      `${operationName} received mismatched ClientSession and DbSession`
    );
  }
  return {
    effectiveSession: normalizedSession ?? bridgedClientSession,
    effectiveTx: tx ?? bridgeClientSessionToDbSession(normalizedSession, 'main')
  };
};

/** 归一化必填双会话入口：要求至少传入 `session` 或 `tx` 之一并校验一致性，防止多步写入脱离事务边界。 */
export const requirePermissionSession = ({
  session,
  tx,
  operationName
}: {
  session?: ClientSession | null;
  tx?: DbSession;
  operationName: string;
}): {
  effectiveSession?: ClientSession;
  effectiveTx?: DbSession;
} => {
  // TypeScript 经 RequiredPermissionSession 禁止省略两者或传入 null；
  // 运行时仅兼容测试全局 mock（test/mocks/common/mongo.ts）透传的 `session: null` 占位值，漏传两者时立即 fail-closed。
  if (session === undefined && tx === undefined) {
    throw new DbConfigurationError(`${operationName} requires session or tx`);
  }
  return normalizePermissionSession({ session, tx, operationName });
};

const assertResourceTreeSource = ({
  resourceTreeAdapter,
  resourceModel,
  requireWritable,
  operationName
}: {
  resourceTreeAdapter?: ResourceTreePermissionAdapter;
  resourceModel?: ResourceModel;
  requireWritable: boolean;
  operationName: string;
}): void => {
  if (resourceTreeAdapter !== undefined && resourceModel !== undefined) {
    throw new Error(
      `${operationName} accepts either resourceTreeAdapter or resourceModel, not both`
    );
  }
  if (resourceTreeAdapter === undefined && resourceModel === undefined) {
    throw new Error(`${operationName} requires resourceTreeAdapter or resourceModel`);
  }
  if (
    requireWritable &&
    resourceTreeAdapter !== undefined &&
    typeof resourceTreeAdapter.setInheritPermission !== 'function'
  ) {
    throw new Error(`${operationName} requires resourceTreeAdapter.setInheritPermission`);
  }
};

/** 兼容未迁资源（App/Skill/Dataset/Collection）的无状态过渡适配器，待全量迁入 DAL 后移除。 */
const createMongooseResourceTreeAdapter = (
  resourceModel: ResourceModel
): WritableResourceTreePermissionAdapter => ({
  findCollectionDatasetId: async ({ teamId, collectionId, tx }) => {
    const mongoSession = bridgeDbSessionToClientSession(tx, 'main');
    const doc = await resourceModel
      .findOne({ _id: collectionId, teamId }, { datasetId: 1 })
      .lean<{ datasetId?: string } | null>()
      .session(mongoSession ?? null);
    return doc?.datasetId ? String(doc.datasetId) : undefined;
  },
  findDirectChildren: ({ teamId, datasetId, parentIds, tx }) => {
    const mongoSession = bridgeDbSessionToClientSession(tx, 'main');
    return resourceModel
      .find(
        {
          teamId,
          ...(datasetId ? { datasetId } : {}),
          parentId: { $in: parentIds }
        },
        { _id: 1, parentId: 1, inheritPermission: 1 }
      )
      .lean<ResourceTreePermissionDescendant[]>()
      .session(mongoSession ?? null);
  },
  setInheritPermission: async ({ teamId, resourceId, inheritPermission, tx }) => {
    const mongoSession = bridgeDbSessionToClientSession(tx, 'main');
    await resourceModel.updateOne(
      { _id: resourceId, teamId },
      { inheritPermission },
      mongoSession ? { session: mongoSession } : undefined
    );
  }
});

const resolveResourceTreeAdapter = ({
  resourceTreeAdapter,
  resourceModel,
  operationName
}: {
  resourceTreeAdapter?: ResourceTreePermissionAdapter;
  resourceModel?: ResourceModel;
  operationName: string;
}): ResourceTreePermissionAdapter => {
  assertResourceTreeSource({
    resourceTreeAdapter,
    resourceModel,
    requireWritable: false,
    operationName
  });
  return resourceTreeAdapter ?? createMongooseResourceTreeAdapter(resourceModel!);
};

const resolveWritableResourceTreeAdapter = ({
  resourceTreeAdapter,
  resourceModel,
  operationName
}: {
  resourceTreeAdapter?: WritableResourceTreePermissionAdapter;
  resourceModel?: ResourceModel;
  operationName: string;
}): WritableResourceTreePermissionAdapter => {
  assertResourceTreeSource({
    resourceTreeAdapter,
    resourceModel,
    requireWritable: true,
    operationName
  });
  return resourceTreeAdapter ?? createMongooseResourceTreeAdapter(resourceModel!);
};

/** 在已校验来源与会话边界后按层传播资源树 ACL 变更。 */
const propagateResourceTreePermissions = async ({
  resource,
  adapter,
  resourceType,
  oldParentCollaborators,
  newParentCollaborators,
  stopResourceIds,
  effectiveSession,
  effectiveTx
}: {
  resource: SyncChildrenPermissionResourceType;
  adapter: ResourceTreePermissionAdapter;
  resourceType: PerResourceTypeEnum;
  oldParentCollaborators: CollaboratorItemType[];
  newParentCollaborators: CollaboratorItemType[];
  stopResourceIds?: ReadonlySet<string>;
  effectiveSession?: ClientSession;
  effectiveTx?: DbSession;
}) => {
  const oldInheritedCollaborators = toInheritedCollaborators(oldParentCollaborators);
  const newInheritedCollaborators = toInheritedCollaborators(newParentCollaborators);
  const parentCollaboratorsById = new Map(
    [...oldInheritedCollaborators, ...newInheritedCollaborators].map((collaborator) => [
      getCollaboratorId(collaborator),
      collaborator
    ])
  );
  const oldParentPermissions = new Map(
    oldInheritedCollaborators.map((collaborator) => [
      getCollaboratorId(collaborator),
      collaborator.permission
    ])
  );
  const newParentPermissions = new Map(
    newInheritedCollaborators.map((collaborator) => [
      getCollaboratorId(collaborator),
      collaborator.permission
    ])
  );
  const affectedCollaborators = Array.from(parentCollaboratorsById.values()).filter(
    (collaborator) => {
      const collaboratorId = getCollaboratorId(collaborator);
      return oldParentPermissions.get(collaboratorId) !== newParentPermissions.get(collaboratorId);
    }
  );
  const affectedCollaboratorIds = affectedCollaborators.map(
    ({ permission: _, ...collaborator }) => collaborator
  );
  const affectedCollaboratorIdSet = new Set(affectedCollaborators.map(getCollaboratorId));
  const oldAffectedParentCollaborators = oldParentCollaborators.filter((collaborator) =>
    affectedCollaboratorIdSet.has(getCollaboratorId(collaborator))
  );
  const newAffectedParentCollaborators = newParentCollaborators.filter((collaborator) =>
    affectedCollaboratorIdSet.has(getCollaboratorId(collaborator))
  );

  if (affectedCollaborators.length === 0) {
    return;
  }

  // Collection 的 parentId 索引以 datasetId 为前缀；固定根的范围并复用于每层查询。
  // 兼容未携带 datasetId 的旧调用方，避免后续每层跨知识库定位 parentId。
  const collectionDatasetId = await (async () => {
    if (resourceType !== PerResourceTypeEnum.collection) return undefined;
    const datasetId =
      resource.datasetId ??
      (await adapter.findCollectionDatasetId?.({
        teamId: resource.teamId,
        collectionId: String(resource._id),
        tx: effectiveTx
      }));
    if (!datasetId) throw new Error('Collection dataset not found');
    return String(datasetId);
  })();

  const allDescendantIds: string[] = [];
  const descendantNodes: ResourceTreePermissionDescendant[] = [];
  let pendingParentIds = [String(resource._id)];

  // 按层查询资源树，每次只查询当前 frontier 的直接子资源，避免加载整个团队资源。
  while (pendingParentIds.length > 0) {
    const children = await adapter.findDirectChildren({
      teamId: resource.teamId,
      datasetId: collectionDatasetId,
      parentIds: pendingParentIds,
      tx: effectiveTx
    });
    // 被 stop 的节点不加入下一层 frontier，因此其整个分支都交由调用方的独立同步计划处理。
    const inheritingChildren = children.filter(
      (child) =>
        shouldInheritResourcePermission(child.inheritPermission) &&
        !stopResourceIds?.has(String(child._id))
    );

    descendantNodes.push(...inheritingChildren);
    allDescendantIds.push(...inheritingChildren.map((child) => String(child._id)));
    pendingParentIds = inheritingChildren.map((child) => String(child._id));
  }

  if (allDescendantIds.length === 0) {
    return;
  }

  const permissionRows = await resourcePermissionRepo.findByResourceIdsAndCollaborators({
    teamId: resource.teamId,
    resourceType,
    resourceIds: allDescendantIds,
    collaborators: affectedCollaboratorIds,
    session: effectiveSession,
    tx: effectiveTx
  });

  const permissionsByResource = new Map<string, CollaboratorItemType[]>();
  for (const row of permissionRows) {
    const rows = permissionsByResource.get(String(row.resourceId)) ?? [];
    rows.push(row);
    permissionsByResource.set(String(row.resourceId), rows);
  }

  const calculatorsByResourceId = new Map([
    [
      String(resource._id),
      createInheritedResourceCollaboratorCalculator({
        oldParentCollaborators: oldAffectedParentCollaborators,
        newParentCollaborators: newAffectedParentCollaborators
      })
    ]
  ]);
  const resourceIdsWithChildren = new Set(descendantNodes.map((node) => String(node.parentId)));
  const permissionPatches: ResourcePermissionPatch[] = [];

  const appendPermissionPatches = ({
    resourceId,
    oldCollaborators,
    newCollaborators
  }: {
    resourceId: string;
    oldCollaborators: CollaboratorItemType[];
    newCollaborators: CollaboratorItemType[];
  }) => {
    const oldCollaboratorsById = new Map(
      oldCollaborators.map((collaborator) => [getCollaboratorId(collaborator), collaborator])
    );
    const newCollaboratorsById = new Map(
      newCollaborators.map((collaborator) => [getCollaboratorId(collaborator), collaborator])
    );

    for (const collaborator of affectedCollaborators) {
      const collaboratorId = getCollaboratorId(collaborator);
      const oldCollaborator = oldCollaboratorsById.get(collaboratorId);
      const newCollaborator = newCollaboratorsById.get(collaboratorId);

      if (oldCollaborator?.permission === newCollaborator?.permission) continue;

      if (newCollaborator) {
        const { permission, ...collaborator } = newCollaborator;
        permissionPatches.push({
          resourceId,
          collaborator,
          action: oldCollaborator ? 'update' : 'insert',
          permission
        });
      } else if (oldCollaborator) {
        const { permission: _, ...collaborator } = oldCollaborator;
        permissionPatches.push({
          resourceId,
          collaborator,
          action: 'delete'
        });
      }
    }
  };

  // descendantNodes 按层收集，父节点的计算器会在子节点前准备完成。
  for (const child of descendantNodes) {
    const childId = String(child._id);
    const parentId = String(child.parentId);
    const calculateChildCollaborators = calculatorsByResourceId.get(parentId);
    if (!calculateChildCollaborators) continue;

    const oldChildCollaborators = permissionsByResource.get(childId) ?? [];
    const newChildCollaborators = calculateChildCollaborators(oldChildCollaborators);

    appendPermissionPatches({
      resourceId: childId,
      oldCollaborators: oldChildCollaborators,
      newCollaborators: newChildCollaborators
    });

    if (resourceIdsWithChildren.has(childId)) {
      calculatorsByResourceId.set(
        childId,
        createInheritedResourceCollaboratorCalculator({
          oldParentCollaborators: oldChildCollaborators,
          newParentCollaborators: newChildCollaborators
        })
      );
    }
  }

  if (permissionPatches.length > 0) {
    await resourcePermissionRepo.patchResources({
      teamId: resource.teamId,
      resourceType,
      patches: permissionPatches,
      session: effectiveSession,
      tx: effectiveTx
    });
  }
};

export const syncResourceTreePermissions = async ({
  resource,
  resourceTreeAdapter,
  resourceModel,
  resourceType,
  oldParentCollaborators,
  newParentCollaborators,
  stopResourceIds,
  session,
  tx
}: {
  resource: SyncChildrenPermissionResourceType;
  resourceType: PerResourceTypeEnum;
  oldParentCollaborators: CollaboratorItemType[];
  newParentCollaborators: CollaboratorItemType[];
  /** 停在这些节点之前：它们会由调用方使用各自的新快照单独同步。 */
  stopResourceIds?: ReadonlySet<string>;
} & ResourceTreePermissionSource &
  RequiredPermissionSession) => {
  const { effectiveSession, effectiveTx } = requirePermissionSession({
    session,
    tx,
    operationName: 'syncResourceTreePermissions'
  });
  const adapter = resolveResourceTreeAdapter({
    resourceTreeAdapter,
    resourceModel,
    operationName: 'syncResourceTreePermissions'
  });
  return propagateResourceTreePermissions({
    resource,
    adapter,
    resourceType,
    oldParentCollaborators,
    newParentCollaborators,
    stopResourceIds,
    effectiveSession,
    effectiveTx
  });
};

/**
 * 更新一个资源自身 ACL，并以 old/new 快照传播到所有继承子资源。
 * 调用方必须在写入父级 ACL 前取得 oldCollaborators。
 */
export const updateResourceCollaborators = async ({
  resource,
  resourceTreeAdapter,
  resourceModel,
  resourceType,
  oldCollaborators,
  newCollaborators,
  parentCollaborators,
  session,
  tx
}: {
  resource: SyncChildrenPermissionResourceType;
  resourceType: PerResourceTypeEnum;
  oldCollaborators: CollaboratorItemType[];
  newCollaborators: CollaboratorItemType[];
  /** 兼容旧版协作者 API，用于判断继承冲突。 */
  parentCollaborators?: CollaboratorItemType[];
} & WritableResourceTreePermissionSource &
  RequiredPermissionSession) => {
  const { effectiveSession, effectiveTx } = requirePermissionSession({
    session,
    tx,
    operationName: 'updateResourceCollaborators'
  });
  const adapter = resolveWritableResourceTreeAdapter({
    resourceTreeAdapter,
    resourceModel,
    operationName: 'updateResourceCollaborators'
  });

  // 冲突判断放宽为「有父级」：根 collection（parentId 空）传入 dataset 父级 clbs 时同样可触发
  if (
    parentCollaborators &&
    shouldInheritResourcePermission(resource.inheritPermission) &&
    (resource.parentId || parentCollaborators.length > 0) &&
    checkRoleUpdateConflict({
      parentClbs: parentCollaborators,
      newChildClbs: newCollaborators
    })
  ) {
    await adapter.setInheritPermission({
      teamId: resource.teamId,
      resourceId: String(resource._id),
      inheritPermission: false,
      tx: effectiveTx
    });
  }

  await resourcePermissionRepo.replaceResource({
    teamId: resource.teamId,
    resourceType,
    resourceId: String(resource._id),
    collaborators: newCollaborators,
    session: effectiveSession,
    tx: effectiveTx
  });
  await propagateResourceTreePermissions({
    resource,
    adapter,
    resourceType,
    oldParentCollaborators: oldCollaborators,
    newParentCollaborators: newCollaborators,
    effectiveSession,
    effectiveTx
  });
};

/** 移动资源时替换资源自身 ACL，并按新快照同步继承子树。 */
export const moveResourcePermissions = async ({
  resource,
  newParentId,
  resourceTreeAdapter,
  resourceModel,
  resourceType,
  newParentCollaborators,
  oldParentCollaborators: oldParentCollaboratorsOverride,
  session,
  tx
}: {
  resource: SyncChildrenPermissionResourceType;
  newParentId?: ParentIdType;
  resourceType: PerResourceTypeEnum;
  newParentCollaborators: CollaboratorItemType[];
  /** 旧父级快照覆盖（'从根移动'：根 collection 旧父级 = dataset，缺省时内部按 resource.parentId 读取）。 */
  oldParentCollaborators?: CollaboratorItemType[];
} & ResourceTreePermissionSource &
  RequiredPermissionSession) => {
  const { effectiveSession, effectiveTx } = requirePermissionSession({
    session,
    tx,
    operationName: 'moveResourcePermissions'
  });
  const adapter = resolveResourceTreeAdapter({
    resourceTreeAdapter,
    resourceModel,
    operationName: 'moveResourcePermissions'
  });

  // 同一事务 session 内必须串行读取
  const oldParentCollaborators =
    oldParentCollaboratorsOverride ??
    (resource.parentId
      ? await resourcePermissionRepo.findByResource({
          teamId: resource.teamId,
          resourceType,
          resourceId: String(resource.parentId),
          session: effectiveSession,
          tx: effectiveTx
        })
      : []);
  const oldResourceCollaborators = await resourcePermissionRepo.findByResource({
    teamId: resource.teamId,
    resourceType,
    resourceId: String(resource._id),
    session: effectiveSession,
    tx: effectiveTx
  });
  const newResourceCollaborators = calculateInheritedResourceCollaborators({
    oldParentCollaborators,
    newParentCollaborators,
    childCollaborators: oldResourceCollaborators
  });

  await resourcePermissionRepo.replaceResource({
    teamId: resource.teamId,
    resourceType,
    resourceId: String(resource._id),
    collaborators: newResourceCollaborators,
    session: effectiveSession,
    tx: effectiveTx
  });

  await propagateResourceTreePermissions({
    resource,
    adapter,
    resourceType,
    oldParentCollaborators: oldResourceCollaborators,
    newParentCollaborators: newResourceCollaborators,
    effectiveSession,
    effectiveTx
  });

  return { newParentId, collaborators: newResourceCollaborators };
};

/** 恢复继承时保留相对当前父级独有的权限位，并同步整个子树。 */
export const resumeResourcePermissionInheritance = async ({
  resource,
  resourceTreeAdapter,
  resourceModel,
  resourceType,
  parentResourceType,
  parentResourceId,
  session,
  tx
}: {
  resource: SyncChildrenPermissionResourceType;
  resourceType: PerResourceTypeEnum;
  /** 跨类型父级覆盖（根 collection → dataset）。缺省时父级 = resource.parentId（同类型）。 */
  parentResourceType?: PerResourceTypeEnum;
  parentResourceId?: string;
  session?: ClientSession;
  tx?: DbSession;
} & WritableResourceTreePermissionSource) => {
  const { effectiveSession, effectiveTx } = normalizePermissionSession({
    session,
    tx,
    operationName: 'resumeResourcePermissionInheritance'
  });
  // 进入事务前先解析并校验来源合法性，避免配置错误仍开启空事务。
  const adapter = resolveWritableResourceTreeAdapter({
    resourceTreeAdapter,
    resourceModel,
    operationName: 'resumeResourcePermissionInheritance'
  });

  const fn = async ({
    activeSession,
    activeTx
  }: {
    activeSession?: ClientSession;
    activeTx?: DbSession;
  }) => {
    const parentCollaborators =
      (parentResourceId ?? resource.parentId)
        ? await resourcePermissionRepo.findByResource({
            teamId: resource.teamId,
            resourceType: parentResourceType ?? resourceType,
            resourceId: String(parentResourceId ?? resource.parentId),
            session: activeSession,
            tx: activeTx
          })
        : [];
    const oldResourceCollaborators = await resourcePermissionRepo.findByResource({
      teamId: resource.teamId,
      resourceType,
      resourceId: String(resource._id),
      session: activeSession,
      tx: activeTx
    });
    const newResourceCollaborators = calculateInheritedResourceCollaborators({
      oldParentCollaborators: parentCollaborators,
      newParentCollaborators: parentCollaborators,
      childCollaborators: oldResourceCollaborators
    });

    await resourcePermissionRepo.replaceResource({
      teamId: resource.teamId,
      resourceType,
      resourceId: String(resource._id),
      collaborators: newResourceCollaborators,
      session: activeSession,
      tx: activeTx
    });
    await propagateResourceTreePermissions({
      resource,
      adapter,
      resourceType,
      oldParentCollaborators: oldResourceCollaborators,
      newParentCollaborators: newResourceCollaborators,
      effectiveSession: activeSession,
      effectiveTx: activeTx
    });
    await adapter.setInheritPermission({
      teamId: resource.teamId,
      resourceId: String(resource._id),
      inheritPermission: true,
      tx: activeTx
    });
  };

  if (effectiveSession !== undefined || effectiveTx !== undefined) {
    return fn({ activeSession: effectiveSession, activeTx: effectiveTx });
  }
  return mongoSessionRun((activeSession) =>
    fn({
      activeSession: activeSession ?? undefined,
      activeTx: bridgeClientSessionToDbSession(activeSession, 'main')
    })
  );
};
