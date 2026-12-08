import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  Types,
  type AnyBulkWriteOperation,
  type ClientSession,
  type MongoBulkWriteResult,
  type MongoDeleteResult,
  type MongoFindCursor
} from '../../../common/mongo';
import {
  bridgeDbSessionToClientSession,
  MongoTransactionConflictError
} from '../../../common/mongo/sessionRun';
import {
  CommonRolePerMap,
  NullRoleVal,
  OwnerPermissionVal,
  OwnerRoleVal,
  PerResourceTypeEnum
} from '@fastgpt/global/support/permission/constant';
import { calculatePermissionByRole } from '@fastgpt/global/support/permission/controller';
import { AppRolePerMap } from '@fastgpt/global/support/permission/app/constant';
import { TeamRolePerMap } from '@fastgpt/global/support/permission/user/constant';
import { sumPer } from '@fastgpt/global/support/permission/utils';
import type {
  CollaboratorIdType,
  CollaboratorItemType
} from '@fastgpt/global/support/permission/collaborator';
import type {
  PermissionValueType,
  ResourcePermissionType,
  RolePerMapType
} from '@fastgpt/global/support/permission/type';
import { MongoResourcePermission } from '../schema';
import { pickCollaboratorIdFields } from '../utils';

type ResourcePermissionQuery = {
  teamId: string;
  resourceType: PerResourceTypeEnum;
  resourceId?: string;
};

export type ResourcePermissionMatchLogic = 'or' | 'and';

type ResourcePermissionResourceKey = 'resourceId' | 'resourceName';

type ResourcePermissionCollaboratorQuery = {
  teamId?: string;
  resourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
  resourceIds?: string[];
  collaborator: CollaboratorIdType;
  session?: ClientSession;
};

type ResourcePermissionResourceSelector = {
  resourceId?: string;
  resourceName?: string;
};

type ResourcePermissionSnapshot = {
  resourceId: string;
  collaborators: CollaboratorItemType[];
};

export type ResourcePermissionMemberBitsQuery = {
  teamId: string;
  resourceType: PerResourceTypeEnum;
  resourceIds: string[];
  tmbId: string;
  groupIds: string[];
  orgIds: string[];
  permissionMask: PermissionValueType;
};

export type ResourcePermissionMemberRow = Pick<
  ResourcePermissionType,
  'resourceId' | 'permission'
> & {
  tmbId?: string;
  groupId?: string;
  orgId?: string;
};

export type ResourcePermissionUpsertEntry = {
  resourceId: string;
  collaborator: CollaboratorIdType;
  permission: PermissionValueType;
};

export type ResourcePermissionPatch =
  | {
      resourceId: string;
      collaborator: CollaboratorIdType;
      action: 'insert';
      permission: PermissionValueType;
    }
  | {
      resourceId: string;
      collaborator: CollaboratorIdType;
      action: 'update';
      permission: PermissionValueType;
    }
  | {
      resourceId: string;
      collaborator: CollaboratorIdType;
      action: 'delete';
    };

type FindResourceKeysByCollaboratorsPermissionProps = {
  teamId: string;
  resourceType: PerResourceTypeEnum;
  tmbId: string;
  groupIds: string[];
  orgIds: string[];
  permission: PermissionValueType;
  matchLogic: ResourcePermissionMatchLogic;
  personalPermissionPriority: boolean;
  rolePerMap?: RolePerMapType;
};

const withSession = (session?: ClientSession) => (session ? { session } : undefined);

/** 统一校验并归一化历史 `ClientSession` 与新 `DbSession` 双会话入口（在早退分支前调用）。 */
const toMongoSessionOptions = (
  session: ClientSession | null | undefined,
  tx: DbSession | undefined,
  operationName: string
): { session: ClientSession } | undefined => {
  const normalizedSession = session ?? undefined;
  const bridgedSession = bridgeDbSessionToClientSession(tx, 'main');
  if (normalizedSession !== undefined && tx !== undefined && normalizedSession !== bridgedSession) {
    throw new DbConfigurationError(
      `resourcePermissionRepo.${operationName} received mismatched ClientSession and DbSession`
    );
  }
  const resolved = normalizedSession ?? bridgedSession;
  return resolved ? { session: resolved } : undefined;
};

const assertValidPermissionMask = (permissionMask: PermissionValueType): void => {
  if (!Number.isSafeInteger(permissionMask) || permissionMask <= 0) {
    throw new Error('Permission mask must be a positive safe integer');
  }
};

/** 构造候选资源集合上的成员位掩码过滤条件（个人 / 组 `$in` / 组织 `$in` 三分支匹配部分索引）。 */
const buildMemberPermissionBitsFilter = ({
  teamId,
  resourceType,
  resourceIds,
  tmbId,
  groupIds,
  orgIds,
  permissionMask
}: ResourcePermissionMemberBitsQuery) => {
  const uniqueGroupIds = Array.from(new Set(groupIds));
  const uniqueOrgIds = Array.from(new Set(orgIds));
  return {
    resourceType,
    teamId,
    resourceId: { $in: resourceIds },
    permission: { $bitsAnySet: permissionMask },
    $or: [
      { tmbId },
      ...(uniqueGroupIds.length > 0 ? [{ groupId: { $in: uniqueGroupIds } }] : []),
      ...(uniqueOrgIds.length > 0 ? [{ orgId: { $in: uniqueOrgIds } }] : [])
    ]
  };
};

const resourceIdFilter = (resourceId?: string) =>
  // 历史团队 ACL 既可能存储 null，也可能没有 resourceId 字段。
  resourceId === null || resourceId === undefined || resourceId === ''
    ? { resourceId: null }
    : { resourceId };

/** 批量插入快照行；新建资源无需先删除 ACL，重复资源 ID 按最后一份快照归一。 */
const insertResourcePermissionSnapshots = async ({
  teamId,
  resourceType,
  resources,
  session
}: ResourcePermissionQuery & {
  resources: ResourcePermissionSnapshot[];
  session?: ClientSession;
}) => {
  const snapshots = new Map(
    resources.map((resource) => [String(resource.resourceId), resource.collaborators])
  );
  const documents = Array.from(snapshots).flatMap(([resourceId, collaborators]) =>
    collaborators.map(
      (collaborator) =>
        ({
          teamId,
          resourceType,
          resourceId,
          permission: collaborator.permission,
          ...pickCollaboratorIdFields(collaborator)
        }) as ResourcePermissionType
    )
  );
  const insertBatchSize = 100000;
  for (let index = 0; index < documents.length; index += insertBatchSize) {
    await MongoResourcePermission.insertMany(documents.slice(index, index + insertBatchSize), {
      ...(session ? { session } : {}),
      ordered: true
    });
  }
};

/**
 * resource_permissions 的唯一数据访问入口。
 * 该模块只处理查询、写入和删除，不包含父子资源权限语义。
 */
export const resourcePermissionRepo = {
  findByResource: async ({
    teamId,
    resourceType,
    resourceId,
    session,
    tx
  }: ResourcePermissionQuery & { session?: ClientSession; tx?: DbSession }) => {
    const sessionOpts = toMongoSessionOptions(session, tx, 'findByResource');
    return MongoResourcePermission.find(
      {
        teamId,
        resourceType,
        ...resourceIdFilter(resourceId)
      },
      undefined,
      sessionOpts
    ).lean();
  },

  findByResourceIds: ({
    teamId,
    resourceType,
    resourceIds,
    session
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceIds: string[];
    session?: ClientSession;
  }) =>
    MongoResourcePermission.find(
      {
        teamId,
        resourceType,
        resourceId: { $in: resourceIds }
      },
      undefined,
      withSession(session)
    ).lean(),

  findByResourceIdsAndCollaborators: async ({
    teamId,
    resourceType,
    resourceIds,
    collaborators,
    session,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceIds: string[];
    collaborators: CollaboratorIdType[];
    session?: ClientSession;
    tx?: DbSession;
  }) => {
    const sessionOpts = toMongoSessionOptions(session, tx, 'findByResourceIdsAndCollaborators');
    if (resourceIds.length === 0 || collaborators.length === 0) return [];

    const collaboratorFilters = collaborators
      .map(pickCollaboratorIdFields)
      .filter((filter) => Object.keys(filter).length === 1);
    if (collaboratorFilters.length === 0) return [];

    return MongoResourcePermission.find(
      {
        teamId,
        resourceType,
        resourceId: { $in: resourceIds },
        $or: collaboratorFilters
      },
      'resourceId permission tmbId groupId orgId',
      sessionOpts
    ).lean();
  },

  /**
   * 按候选资源 ID 与成员主体（个人/用户组/组织）查询命中任意指定角色位的 ACL 行，
   * 供批量权限解析（如 Collection 列表）使用。
   */
  findByResourceIdsWithAnyPermissionBits: async ({
    teamId,
    resourceType,
    resourceIds,
    tmbId,
    groupIds,
    orgIds,
    permissionMask
  }: ResourcePermissionMemberBitsQuery): Promise<ResourcePermissionMemberRow[]> => {
    assertValidPermissionMask(permissionMask);
    const uniqueResourceIds = Array.from(new Set(resourceIds));
    if (uniqueResourceIds.length === 0) return [];

    return MongoResourcePermission.find(
      buildMemberPermissionBitsFilter({
        teamId,
        resourceType,
        resourceIds: uniqueResourceIds,
        tmbId,
        groupIds,
        orgIds,
        permissionMask
      }),
      { resourceId: 1, permission: 1, tmbId: 1, groupId: 1, orgId: 1 }
    ).lean<ResourcePermissionMemberRow[]>();
  },

  /**
   * 按候选资源 ID 与成员主体（个人/用户组/组织）筛选命中任意指定角色位的去重资源 ID 列表，
   * 在数据库侧通过位运算过滤后仅返回去重 ID，无需加载完整 ACL 行。
   */
  findDistinctResourceIdsWithAnyPermissionBits: async ({
    teamId,
    resourceType,
    resourceIds,
    tmbId,
    groupIds,
    orgIds,
    permissionMask
  }: ResourcePermissionMemberBitsQuery): Promise<string[]> => {
    assertValidPermissionMask(permissionMask);
    const uniqueResourceIds = Array.from(new Set(resourceIds));
    if (uniqueResourceIds.length === 0) return [];

    const distinctResourceIds = await MongoResourcePermission.distinct(
      'resourceId',
      buildMemberPermissionBitsFilter({
        teamId,
        resourceType,
        resourceIds: uniqueResourceIds,
        tmbId,
        groupIds,
        orgIds,
        permissionMask
      })
    );
    return distinctResourceIds
      .filter((resourceId) => resourceId !== null && resourceId !== undefined)
      .map(String);
  },

  findByResourceName: ({
    teamId,
    resourceType,
    resourceName,
    session
  }: ResourcePermissionQuery & { resourceName: string; session?: ClientSession }) =>
    MongoResourcePermission.find(
      { teamId, resourceType, resourceName },
      undefined,
      withSession(session)
    ).lean(),

  findByTeam: ({
    teamId,
    resourceType,
    session
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    session?: ClientSession;
  }) =>
    MongoResourcePermission.find(
      {
        teamId,
        resourceType,
        $or: [{ resourceId: { $exists: true } }, { resourceName: { $exists: true } }]
      },
      undefined,
      withSession(session)
    ).lean(),

  /**
   * 查询成员对资源拥有指定权限位的资源标识。
   * ACL 中保存的是 role 位，查询会先转换为可满足目标权限的 role 位；group/org ACL 会按资源合并，
   * 个人优先时，存在个人 ACL 的资源不会再使用 group/org ACL 补权。
   */
  findResourceKeysByCollaboratorsPermission: async ({
    teamId,
    resourceType,
    tmbId,
    groupIds,
    orgIds,
    permission,
    matchLogic,
    personalPermissionPriority,
    rolePerMap = CommonRolePerMap
  }: FindResourceKeysByCollaboratorsPermissionProps) => {
    if (permission === OwnerPermissionVal) {
      throw new Error('Owner permission must be checked through owner authorization');
    }
    if (matchLogic !== 'or' && matchLogic !== 'and') {
      throw new Error(`Unsupported permission match logic: ${matchLogic}`);
    }

    const getResourceKey = (): ResourcePermissionResourceKey => {
      if (
        [
          PerResourceTypeEnum.app,
          PerResourceTypeEnum.dataset,
          PerResourceTypeEnum.agentSkill,
          // 模型权限已切换到稳定 ID；4163 前旧 resourceName 暂时失效是已接受的迁移窗口语义。
          PerResourceTypeEnum.model
        ].includes(resourceType)
      ) {
        return 'resourceId';
      }
      throw new Error(`Resource type ${resourceType} does not support resource list queries`);
    };

    const getPermissionBits = () => {
      if (!Number.isSafeInteger(permission) || permission <= 0) {
        throw new Error('Permission mask must be a positive safe integer');
      }

      const bits: number[] = [];
      let remaining = permission;
      let bit = 1;
      while (remaining > 0) {
        if (remaining % 2 === 1) bits.push(bit);
        remaining = Math.floor(remaining / 2);
        bit *= 2;
      }
      return bits;
    };

    const getRoleMasks = () => {
      const permissionBits = getPermissionBits();
      const rolePerMap =
        resourceType === PerResourceTypeEnum.app ? AppRolePerMap : CommonRolePerMap;
      return permissionBits.map((permissionBit) => {
        const roleMask = Array.from(rolePerMap.entries()).reduce(
          (mask, [role, rolePermission]) =>
            (rolePermission & permissionBit) === permissionBit ? mask | role : mask,
          0
        );
        if (roleMask === 0) {
          throw new Error(`Permission bit ${permissionBit} is not supported by common roles`);
        }
        return roleMask;
      });
    };

    const getRolePermissionFilter = (roleMask: number) => {
      const isSingleRole = (roleMask & (roleMask - 1)) === 0;
      return isSingleRole ? { $bitsAllSet: roleMask } : { $bitsAnySet: roleMask };
    };

    const toResourceKeySet = (resourceKeys: unknown[]) =>
      new Set(resourceKeys.filter((key) => key !== undefined && key !== null).map(String));

    const intersectSets = (sets: Set<string>[]) => {
      if (sets.length === 0) return new Set<string>();
      const [first, ...rest] = sets;
      return new Set(Array.from(first).filter((key) => rest.every((set) => set.has(key))));
    };

    const differenceSets = (left: Set<string>, right: Set<string>) =>
      new Set(Array.from(left).filter((key) => !right.has(key)));

    const resourceKey = getResourceKey();
    const roleMasks = getRoleMasks();
    const baseQuery = {
      teamId,
      resourceType,
      [resourceKey]: { $exists: true }
    };

    const findResourceKeys = async ({
      collaborators,
      permissionFilter
    }: {
      collaborators: Record<string, unknown>[];
      permissionFilter?: Record<string, unknown>;
    }) => {
      if (collaborators.length === 0) return new Set<string>();

      const filter = {
        ...baseQuery,
        ...(collaborators.length === 1 ? collaborators[0] : { $or: collaborators }),
        ...permissionFilter
      };
      const resourceKeys = await MongoResourcePermission.distinct(resourceKey, filter);
      return toResourceKeySet(resourceKeys);
    };

    const findMatchedResourceKeys = async (collaborators: Record<string, unknown>[]) => {
      if (matchLogic === 'or') {
        return findResourceKeys({
          collaborators,
          permissionFilter: {
            permission: getRolePermissionFilter(roleMasks.reduce((mask, role) => mask | role, 0))
          }
        });
      }

      const permissionSets = await Promise.all(
        roleMasks.map((roleMask) =>
          findResourceKeys({
            collaborators,
            permissionFilter: {
              permission: getRolePermissionFilter(roleMask)
            }
          })
        )
      );
      return intersectSets(permissionSets);
    };

    const personalCollaborators = [{ tmbId }];
    const groupAndOrgCollaborators = [
      ...(groupIds.length > 0 ? [{ groupId: { $in: groupIds } }] : []),
      ...(orgIds.length > 0 ? [{ orgId: { $in: orgIds } }] : [])
    ];

    if (!personalPermissionPriority) {
      return Array.from(
        await findMatchedResourceKeys([...personalCollaborators, ...groupAndOrgCollaborators])
      );
    }

    const [personalResourceKeys, personalMatchedResourceKeys, groupAndOrgMatchedResourceKeys] =
      await Promise.all([
        findResourceKeys({ collaborators: personalCollaborators }),
        findMatchedResourceKeys(personalCollaborators),
        findMatchedResourceKeys(groupAndOrgCollaborators)
      ]);

    return Array.from(
      new Set([
        ...personalMatchedResourceKeys,
        ...differenceSets(groupAndOrgMatchedResourceKeys, personalResourceKeys)
      ])
    );
  },

  findOne: ({
    teamId,
    resourceType,
    resourceId,
    collaborator,
    session
  }: ResourcePermissionQuery & {
    collaborator: CollaboratorIdType;
    session?: ClientSession;
  }) =>
    MongoResourcePermission.findOne(
      {
        teamId,
        resourceType,
        ...resourceIdFilter(resourceId),
        ...pickCollaboratorIdFields(collaborator)
      },
      'permission',
      withSession(session)
    ).lean(),

  findOneByResourceName: ({
    teamId,
    resourceType,
    resourceName,
    collaborator,
    session
  }: ResourcePermissionQuery & {
    resourceName: string;
    collaborator: CollaboratorIdType;
    session?: ClientSession;
  }) =>
    MongoResourcePermission.findOne(
      {
        teamId,
        resourceType,
        resourceName,
        ...pickCollaboratorIdFields(collaborator)
      },
      'permission',
      withSession(session)
    ).lean(),

  findByCollaborators: async ({
    teamId,
    resourceType,
    resourceId,
    collaborators,
    session
  }: ResourcePermissionQuery & {
    collaborators: CollaboratorIdType[];
    session?: ClientSession;
  }) => {
    const collaboratorFilters = collaborators.map(pickCollaboratorIdFields).filter((filter) => {
      const [id] = Object.values(filter);
      return (
        Object.keys(filter).length === 1 && typeof id === 'string' && Types.ObjectId.isValid(id)
      );
    });

    if (collaboratorFilters.length === 0) return [];

    return MongoResourcePermission.find(
      {
        teamId,
        resourceType,
        ...resourceIdFilter(resourceId),
        $or: collaboratorFilters
      },
      'permission tmbId groupId orgId resourceId resourceType teamId',
      withSession(session)
    ).lean();
  },

  findByCollaborator: ({
    teamId,
    resourceType,
    resourceIds,
    collaborator,
    session
  }: ResourcePermissionCollaboratorQuery) =>
    MongoResourcePermission.find(
      {
        ...(teamId ? { teamId } : {}),
        ...(resourceType
          ? { resourceType: Array.isArray(resourceType) ? { $in: resourceType } : resourceType }
          : {}),
        ...(resourceIds ? { resourceId: { $in: resourceIds } } : {}),
        ...pickCollaboratorIdFields(collaborator)
      },
      undefined,
      withSession(session)
    ).lean(),

  findTeamCollaborator: ({
    teamId,
    collaborator,
    session
  }: {
    teamId: string;
    collaborator: CollaboratorIdType;
    session?: ClientSession;
  }) =>
    MongoResourcePermission.findOne(
      {
        teamId,
        resourceType: PerResourceTypeEnum.team,
        ...resourceIdFilter(undefined),
        ...pickCollaboratorIdFields(collaborator)
      },
      undefined,
      withSession(session)
    ).lean(),

  insertOne: (document: ResourcePermissionType, session?: ClientSession) =>
    MongoResourcePermission.insertOne(document, withSession(session)),

  bulkWrite: (
    operations: AnyBulkWriteOperation<ResourcePermissionType>[],
    session?: ClientSession
  ): Promise<MongoBulkWriteResult> =>
    MongoResourcePermission.bulkWrite(operations, withSession(session)),

  /** 更新一个协作者的单条 ACL；资源 ID 未传时兼容历史团队 ACL。 */
  updateCollaborator: async ({
    teamId,
    resourceType,
    resourceId,
    resourceName,
    collaborator,
    permission,
    session
  }: ResourcePermissionQuery &
    ResourcePermissionResourceSelector & {
      collaborator: CollaboratorIdType;
      permission: PermissionValueType;
      session?: ClientSession;
    }) => {
    const resourceSelector = resourceName
      ? { resourceName }
      : resourceId !== undefined
        ? { resourceId }
        : resourceIdFilter(undefined);

    return MongoResourcePermission.updateOne(
      {
        teamId,
        resourceType,
        ...resourceSelector,
        ...pickCollaboratorIdFields(collaborator)
      },
      {
        $set: { permission }
      },
      { ...withSession(session), upsert: true }
    );
  },

  /** 为多个资源授予同一协作者权限，缺少 ACL 行时逐资源 upsert。 */
  grantCollaboratorOnResources: async ({
    teamId,
    resourceTypes,
    resourceIds,
    collaborator,
    permission,
    session,
    tx
  }: {
    teamId: string;
    resourceTypes: PerResourceTypeEnum[];
    resourceIds: string[];
    collaborator: CollaboratorIdType;
    permission: PermissionValueType;
    session?: ClientSession;
    tx?: DbSession;
  }) => {
    if (resourceIds.length === 0) return;

    const activeSession = session ?? bridgeDbSessionToClientSession(tx);
    await MongoResourcePermission.bulkWrite(
      resourceIds.flatMap((resourceId) =>
        resourceTypes.map((resourceType) => ({
          updateOne: {
            filter: {
              teamId,
              resourceType,
              resourceId,
              ...pickCollaboratorIdFields(collaborator)
            },
            update: { $set: { permission } },
            upsert: true
          }
        }))
      ) as AnyBulkWriteOperation<ResourcePermissionType>[],
      withSession(activeSession)
    );
  },

  /**
   * 批量 upsert 多个资源上的指定协作者权限行（如启用 Collection 级权限时补齐各资源 owner 行），
   * 避免业务层直接构造底层 Mongo bulkWrite 操作。
   */
  upsertResourceCollaborators: async ({
    teamId,
    resourceType,
    entries,
    session,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    entries: ResourcePermissionUpsertEntry[];
    session?: ClientSession;
    tx?: DbSession;
  }): Promise<void> => {
    const sessionOpts = toMongoSessionOptions(session, tx, 'upsertResourceCollaborators');
    if (entries.length === 0) return;

    const operations: AnyBulkWriteOperation<ResourcePermissionType>[] = entries.map((entry) => {
      const collaboratorFilter = pickCollaboratorIdFields(entry.collaborator);
      if (Object.keys(collaboratorFilter).length !== 1) {
        throw new Error(
          'upsertResourceCollaborators requires exactly one collaborator identifier per entry'
        );
      }
      return {
        updateOne: {
          filter: {
            resourceType,
            teamId,
            resourceId: entry.resourceId,
            ...collaboratorFilter
          },
          update: { $set: { permission: entry.permission } },
          upsert: true
        }
      };
    });

    const batchSize = 1000;
    for (let offset = 0; offset < operations.length; offset += batchSize) {
      await MongoResourcePermission.bulkWrite(
        operations.slice(offset, offset + batchSize),
        sessionOpts
      );
    }
  },

  deleteByResource: ({
    teamId,
    resourceType,
    resourceId,
    session
  }: ResourcePermissionQuery & { session?: ClientSession }): Promise<MongoDeleteResult> =>
    MongoResourcePermission.deleteMany(
      { teamId, resourceType, ...resourceIdFilter(resourceId) },
      withSession(session)
    ),

  deleteByResources: async ({
    teamId,
    resourceType,
    resourceIds,
    session,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceIds: string[];
    session?: ClientSession;
    tx?: DbSession;
  }): Promise<MongoDeleteResult> => {
    const sessionOpts = toMongoSessionOptions(session, tx, 'deleteByResources');
    if (resourceIds.length === 0) {
      return { acknowledged: true, deletedCount: 0 };
    }
    return MongoResourcePermission.deleteMany(
      { teamId, resourceType, resourceId: { $in: resourceIds } },
      sessionOpts
    );
  },

  /** 按团队集合（可选）与资源 ID 批量清理 ACL，支持显式 `tx: DbSession`。 */
  deleteByResourceIdsForTeams: async ({
    teamIds,
    resourceType,
    resourceIds,
    tx
  }: {
    teamIds?: string[];
    resourceType: PerResourceTypeEnum;
    resourceIds: string[];
    tx?: DbSession;
  }): Promise<void> => {
    if (resourceIds.length === 0) return;

    const mongoSession = bridgeDbSessionToClientSession(tx, 'main');
    await MongoResourcePermission.deleteMany(
      {
        resourceType,
        ...(teamIds && teamIds.length > 0
          ? { teamId: { $in: teamIds.map((id) => new Types.ObjectId(id)) } }
          : {}),
        resourceId: { $in: resourceIds }
      },
      withSession(mongoSession)
    );
  },

  /** 资源本体删除后的全团队清理；仅用于全局唯一资源 ID，不能用于普通团队权限操作。 */
  deleteByResourceIdsAcrossTeams: ({
    resourceType,
    resourceIds,
    session
  }: {
    resourceType: PerResourceTypeEnum;
    resourceIds: string[];
    session?: ClientSession;
  }): Promise<MongoDeleteResult> =>
    MongoResourcePermission.deleteMany(
      { resourceType, resourceId: { $in: resourceIds } },
      withSession(session)
    ),

  deleteByTeam: (teamId: string, session?: ClientSession): Promise<MongoDeleteResult> =>
    MongoResourcePermission.deleteMany({ teamId }, withSession(session)),

  /**
   * 按 `_id` 升序稳定游标分页读取协作者在团队内某类资源上实际持有的 ACL 标识（每批严格有界）。
   * 供离职交接在单批内完成筛选、合并与清理，避免全量载入大知识库集合 ACL。
   */
  findCollaboratorResourcePage: async ({
    teamId,
    collaborator,
    resourceType,
    afterId,
    limit,
    session,
    tx
  }: {
    teamId: string;
    collaborator: CollaboratorIdType;
    resourceType: PerResourceTypeEnum;
    afterId?: string;
    limit: number;
    session?: ClientSession;
    tx?: DbSession;
  }): Promise<{
    items: { id: string; resourceId: string }[];
    nextCursor?: string;
  }> => {
    const activeSession = session ?? bridgeDbSessionToClientSession(tx);
    const rows = await MongoResourcePermission.find(
      {
        teamId,
        resourceType,
        ...pickCollaboratorIdFields(collaborator),
        resourceId: { $ne: null },
        ...(afterId ? { _id: { $gt: afterId } } : {})
      },
      '_id resourceId',
      withSession(activeSession)
    )
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    const items = rows
      .filter((row) => Boolean(row.resourceId))
      .map((row) => ({
        id: normalizeEntityId(String(row._id)),
        resourceId: normalizeEntityId(String(row.resourceId))
      }));
    const lastRow = rows.at(-1);
    return {
      items,
      nextCursor:
        rows.length === limit && lastRow ? normalizeEntityId(String(lastRow._id)) : undefined
    };
  },

  deleteCollaborator: ({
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
    if (resourceIds && resourceIds.length === 0) {
      return Promise.resolve({ acknowledged: true, deletedCount: 0 });
    }
    const activeSession = session ?? bridgeDbSessionToClientSession(tx);
    const resourceTypeFilter = resourceType
      ? { resourceType: Array.isArray(resourceType) ? { $in: resourceType } : resourceType }
      : excludeResourceType
        ? {
            resourceType: Array.isArray(excludeResourceType)
              ? { $nin: excludeResourceType }
              : { $ne: excludeResourceType }
          }
        : {};
    return MongoResourcePermission.deleteMany(
      {
        ...(teamId ? { teamId } : {}),
        ...resourceTypeFilter,
        ...(resourceIds ? { resourceId: { $in: resourceIds } } : {}),
        ...pickCollaboratorIdFields(collaborator)
      },
      withSession(activeSession)
    );
  },

  /** 供数据清洗使用的有界游标读取，游标实现仍隐藏在仓储层。 */
  findCursor: ({
    query,
    projection,
    limit,
    batchSize
  }: {
    query: Record<string, unknown>;
    projection: Record<string, 0 | 1>;
    limit: number;
    batchSize: number;
  }): MongoFindCursor<Record<string, unknown>> =>
    MongoResourcePermission.collection
      .find(query as any, { projection })
      .sort({ _id: 1 })
      .limit(limit)
      .batchSize(batchSize),

  deleteByFilter: (filter: unknown): Promise<MongoDeleteResult> =>
    MongoResourcePermission.collection.deleteMany(filter as Record<string, unknown>),

  findOneByFilter: <T>(filter: unknown, projection?: Record<string, 0 | 1>): Promise<T | null> =>
    MongoResourcePermission.collection.findOne<T>(filter as Record<string, unknown>, {
      ...(projection ? { projection } : {})
    }),

  /** 用一个完整快照替换资源 ACL，空快照会删除该资源的全部 ACL 行。 */
  replaceResource: async ({
    teamId,
    resourceType,
    resourceId,
    collaborators,
    session,
    tx
  }: ResourcePermissionQuery & {
    resourceId: string;
    collaborators: CollaboratorItemType[];
    session?: ClientSession;
    tx?: DbSession;
  }) => {
    const sessionOpts = toMongoSessionOptions(session, tx, 'replaceResource');
    await MongoResourcePermission.deleteMany({ teamId, resourceType, resourceId }, sessionOpts);

    if (collaborators.length === 0) return;

    await MongoResourcePermission.insertMany(
      collaborators.map(
        (collaborator) =>
          ({
            teamId,
            resourceType,
            resourceId,
            permission: collaborator.permission,
            ...pickCollaboratorIdFields(collaborator)
          }) as ResourcePermissionType
      ),
      { ...sessionOpts, ordered: true }
    );
  },

  /** 仅用于新建资源的 ACL 初始化；已有资源更新仍使用 replaceResources。 */
  insertResources: insertResourcePermissionSnapshots,

  /** 批量替换多个资源 ACL，避免继承同步按资源串行执行删除和插入。 */
  replaceResources: async ({
    teamId,
    resourceType,
    resources,
    session,
    tx
  }: ResourcePermissionQuery & {
    resources: ResourcePermissionSnapshot[];
    session?: ClientSession;
    tx?: DbSession;
  }) => {
    const sessionOpts = toMongoSessionOptions(session, tx, 'replaceResources');
    if (resources.length === 0) return;

    const snapshots = new Map(
      resources.map((resource) => [String(resource.resourceId), resource.collaborators])
    );
    const resourceIds = Array.from(snapshots.keys());

    await MongoResourcePermission.deleteMany(
      { teamId, resourceType, resourceId: { $in: resourceIds } },
      sessionOpts
    );

    await insertResourcePermissionSnapshots({
      teamId,
      resourceType,
      resources: Array.from(snapshots, ([resourceId, collaborators]) => ({
        resourceId,
        collaborators
      })),
      session: sessionOpts?.session
    });
  },

  /** 批量增量更新资源 ACL，只触碰受影响的协作者行。 */
  patchResources: async ({
    teamId,
    resourceType,
    patches,
    session,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    patches: ResourcePermissionPatch[];
    session?: ClientSession;
    tx?: DbSession;
  }) => {
    const sessionOpts = toMongoSessionOptions(session, tx, 'patchResources');
    if (patches.length === 0) return;

    const patchesByKey = new Map<string, ResourcePermissionPatch>();
    for (const patch of patches) {
      const collaborator = pickCollaboratorIdFields(patch.collaborator);
      patchesByKey.set(`${patch.resourceId}:${JSON.stringify(collaborator)}`, patch);
    }

    const insertDocuments: ResourcePermissionType[] = [];
    const updateOperations: AnyBulkWriteOperation<ResourcePermissionType>[] = [];
    const deleteOperations: AnyBulkWriteOperation<ResourcePermissionType>[] = [];

    for (const patch of patchesByKey.values()) {
      const collaborator = pickCollaboratorIdFields(patch.collaborator);
      const filter = {
        teamId,
        resourceType,
        resourceId: patch.resourceId,
        ...collaborator
      };

      if (patch.action === 'delete') {
        deleteOperations.push({ deleteOne: { filter } });
        continue;
      }

      if (patch.action === 'insert') {
        insertDocuments.push({
          teamId,
          resourceType,
          resourceId: patch.resourceId,
          permission: patch.permission,
          ...collaborator
        } as ResourcePermissionType);
        continue;
      }

      updateOperations.push({
        updateOne: {
          filter,
          update: { $set: { permission: patch.permission } }
        }
      });
    }

    const batchSize = 1000000;
    const runBulkWrite = async (operations: AnyBulkWriteOperation<ResourcePermissionType>[]) => {
      for (let index = 0; index < operations.length; index += batchSize) {
        await MongoResourcePermission.bulkWrite(
          operations.slice(index, index + batchSize),
          sessionOpts
        );
      }
    };

    await runBulkWrite(deleteOperations);

    for (let index = 0; index < updateOperations.length; index += batchSize) {
      const operations = updateOperations.slice(index, index + batchSize);
      const result = await MongoResourcePermission.bulkWrite(operations, sessionOpts);
      if (result.matchedCount !== operations.length) {
        throw new MongoTransactionConflictError(
          new Error('Resource permission update matched fewer rows than expected')
        );
      }
    }

    try {
      for (let index = 0; index < insertDocuments.length; index += batchSize) {
        await MongoResourcePermission.insertMany(insertDocuments.slice(index, index + batchSize), {
          ...sessionOpts,
          ordered: true
        });
      }
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code === 11000 || code === 11001 || code === 112) {
        throw new MongoTransactionConflictError(error);
      }
      throw error;
    }
  },

  /** 用资源名替换完整 ACL，供模型权限使用。 */
  replaceResourceByName: async ({
    teamId,
    resourceType,
    resourceName,
    collaborators,
    session
  }: ResourcePermissionQuery & {
    resourceName: string;
    collaborators: CollaboratorItemType[];
    session?: ClientSession;
  }) => {
    await MongoResourcePermission.deleteMany(
      { teamId, resourceType, resourceName },
      withSession(session)
    );

    if (collaborators.length === 0) return;

    await MongoResourcePermission.insertMany(
      collaborators.map(
        (collaborator) =>
          ({
            teamId,
            resourceType,
            resourceName,
            permission: collaborator.permission,
            ...pickCollaboratorIdFields(collaborator)
          }) as ResourcePermissionType
      ),
      { ...(session ? { session } : {}), ordered: true }
    );
  },

  /** 用完整快照替换团队 ACL，团队 ACL 的 resourceId 兼容 null 和缺失字段。 */
  replaceTeam: async ({
    teamId,
    collaborators,
    session
  }: {
    teamId: string;
    collaborators: CollaboratorItemType[];
    session?: ClientSession;
  }) => {
    await MongoResourcePermission.deleteMany(
      { teamId, resourceType: PerResourceTypeEnum.team, ...resourceIdFilter(undefined) },
      withSession(session)
    );

    if (collaborators.length === 0) return;

    await MongoResourcePermission.insertMany(
      collaborators.map(
        (collaborator) =>
          ({
            teamId,
            resourceType: PerResourceTypeEnum.team,
            permission: collaborator.permission,
            ...pickCollaboratorIdFields(collaborator)
          }) as ResourcePermissionType
      ),
      { ...(session ? { session } : {}), ordered: true }
    );
  },

  /**
   * 将一个成员的 ACL 转移给另一个成员，同资源冲突时按位合并权限。
   * 传入 `newTmbInheritedCollaborators` 时，会在创建接收人个人覆盖行前核对其组/组织继承权限：
   * 若继承权限已覆盖离职成员权限则保留继承关系不写个人行，否则按继承权限与源权限并集写入，避免个人行覆盖导致降级。
   */
  transferTmbPermissions: async ({
    teamId,
    oldTmbId,
    newTmbId,
    resourceType,
    resourceIds,
    newTmbInheritedCollaborators,
    session,
    tx
  }: {
    teamId: string;
    oldTmbId: string;
    newTmbId: string;
    resourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
    resourceIds?: string[];
    newTmbInheritedCollaborators?: CollaboratorIdType[];
    session?: ClientSession;
    tx?: DbSession;
  }) => {
    const normalizedOldTmbId = normalizeEntityId(String(oldTmbId));
    const normalizedNewTmbId = normalizeEntityId(String(newTmbId));
    if (normalizedOldTmbId === normalizedNewTmbId) return;

    const activeSession = session ?? bridgeDbSessionToClientSession(tx);
    const rows = await MongoResourcePermission.find(
      {
        teamId,
        tmbId: { $in: [normalizedOldTmbId, normalizedNewTmbId] },
        ...(resourceType
          ? { resourceType: Array.isArray(resourceType) ? { $in: resourceType } : resourceType }
          : {}),
        ...(resourceIds ? { resourceId: { $in: resourceIds } } : {})
      },
      undefined,
      withSession(activeSession)
    ).lean();

    const oldRows = rows.filter(
      (row) => normalizeEntityId(String(row.tmbId)) === normalizedOldTmbId
    );
    if (oldRows.length === 0) return;

    const resourceKey = (row: {
      resourceType: string;
      resourceId?: unknown;
      resourceName?: unknown;
    }) =>
      `${row.resourceType}:${row.resourceId ? normalizeEntityId(String(row.resourceId)) : ''}:${String(row.resourceName ?? '')}`;

    const newRowMap = new Map(
      rows
        .filter((row) => normalizeEntityId(String(row.tmbId)) === normalizedNewTmbId)
        .map((row) => [resourceKey(row), row])
    );

    // 针对接收人无个人 ACL 的非模型资源，批量读取其成员组/组织继承权限，防止个人 ACL 覆盖规则导致降级。
    // 模型鉴权为 tmb/group/直属组织纯并集、个人行不覆盖继承权限，因此不参与继承覆盖裁剪。
    const inheritedPermissionMap = new Map<string, PermissionValueType>();
    const inheritedCollaboratorFilters = (newTmbInheritedCollaborators ?? [])
      .map((collaborator) => pickCollaboratorIdFields(collaborator))
      .filter((filter) => Object.keys(filter).length > 0);
    if (inheritedCollaboratorFilters.length > 0) {
      const resourceIdsByType = new Map<`${PerResourceTypeEnum}`, Set<string>>();
      const nullResourceIdTypes = new Set<`${PerResourceTypeEnum}`>();

      for (const oldRow of oldRows) {
        if (oldRow.permission === NullRoleVal) continue;
        if (oldRow.resourceType === PerResourceTypeEnum.model) continue;
        if (newRowMap.has(resourceKey(oldRow))) continue;

        if (oldRow.resourceId) {
          const ids = resourceIdsByType.get(oldRow.resourceType) ?? new Set<string>();
          ids.add(normalizeEntityId(String(oldRow.resourceId)));
          resourceIdsByType.set(oldRow.resourceType, ids);
        } else {
          nullResourceIdTypes.add(oldRow.resourceType);
        }
      }

      const mergeInheritedRows = (rows: ResourcePermissionType[]) => {
        for (const row of rows) {
          const key = resourceKey(row);
          inheritedPermissionMap.set(
            key,
            sumPer(inheritedPermissionMap.get(key) ?? NullRoleVal, row.permission) ?? NullRoleVal
          );
        }
      };

      const fetchInherited = (filter: Record<string, unknown>) =>
        MongoResourcePermission.find(
          { teamId, ...filter, $or: inheritedCollaboratorFilters },
          'resourceType resourceId resourceName permission',
          withSession(activeSession)
        ).lean();

      // Mongo 事务内同一 session 不允许并发查询，按资源类型与 1000 条批次顺序读取。
      for (const [type, idSet] of resourceIdsByType.entries()) {
        const ids = Array.from(idSet);
        for (let offset = 0; offset < ids.length; offset += 1000) {
          mergeInheritedRows(
            await fetchInherited({
              resourceType: type,
              resourceId: { $in: ids.slice(offset, offset + 1000) }
            })
          );
        }
      }
      for (const type of nullResourceIdTypes) {
        mergeInheritedRows(
          await fetchInherited({ resourceType: type, ...resourceIdFilter(undefined) })
        );
      }
    }

    const getRolePerMap = (type: `${PerResourceTypeEnum}`): RolePerMapType =>
      type === PerResourceTypeEnum.app
        ? AppRolePerMap
        : type === PerResourceTypeEnum.team
          ? TeamRolePerMap
          : CommonRolePerMap;

    const getUnknownRoleBits = (
      roleValue: PermissionValueType,
      rolePerMap: RolePerMapType
    ): PermissionValueType => {
      if (roleValue === OwnerRoleVal || roleValue <= 0) return 0;
      let knownMask = 0;
      for (const bit of rolePerMap.keys()) {
        knownMask = (knownMask | bit) >>> 0;
      }
      return ((roleValue >>> 0) & ~knownMask) >>> 0;
    };

    const operations: AnyBulkWriteOperation<ResourcePermissionType>[] = [];

    for (const oldRow of oldRows) {
      // 显式空权限（0）仅代表旧成员被单独拒绝，不能转移成接收人的个人拒绝记录而覆盖其组/组织权限。
      if (oldRow.permission === NullRoleVal) {
        operations.push({ deleteOne: { filter: { _id: oldRow._id } } });
        continue;
      }

      const key = resourceKey(oldRow);
      const newRow = newRowMap.get(key);
      if (newRow) {
        // 使用 sumPer 避免 OwnerRoleVal（0xFFFFFFFF）在 JS 有符号按位或时溢出为 -1。
        const mergedPermission = sumPer(oldRow.permission, newRow.permission) ?? NullRoleVal;
        operations.push({ deleteOne: { filter: { _id: oldRow._id } } });
        if (mergedPermission !== newRow.permission) {
          operations.push({
            updateOne: {
              filter: { _id: newRow._id },
              update: {
                $set: {
                  permission: mergedPermission
                }
              }
            }
          });
        }
      } else {
        const inheritedPermission = inheritedPermissionMap.get(key) ?? NullRoleVal;
        const rolePerMap = getRolePerMap(oldRow.resourceType);
        const inheritedEffective =
          inheritedPermission !== NullRoleVal
            ? calculatePermissionByRole({ role: inheritedPermission, rolePerMap })
            : NullRoleVal;
        const sourceEffective = calculatePermissionByRole({ role: oldRow.permission, rolePerMap });
        const sourceUnknownBits = getUnknownRoleBits(oldRow.permission, rolePerMap);
        const inheritedUnknownBits = getUnknownRoleBits(inheritedPermission, rolePerMap);

        if (
          inheritedPermission !== NullRoleVal &&
          sumPer(sourceEffective, inheritedEffective) === inheritedEffective &&
          (sourceUnknownBits & ~inheritedUnknownBits) >>> 0 === 0
        ) {
          // 接收人通过组/组织继承的有效能力（及未知存储位）已完全覆盖离职成员所授角色，直接删源行并保留组/组织继承，
          // 避免把 ManageRoleVal 等继承角色固化到个人 ACL 而导致撤销组授权后无法收回权限。
          operations.push({ deleteOne: { filter: { _id: oldRow._id } } });
        } else {
          const mergedPermission = sumPer(oldRow.permission, inheritedPermission) ?? NullRoleVal;
          operations.push({
            updateOne: {
              filter: { _id: oldRow._id },
              update: {
                $set: {
                  tmbId: normalizedNewTmbId,
                  ...(mergedPermission !== oldRow.permission
                    ? { permission: mergedPermission }
                    : {})
                }
              }
            }
          });
        }
      }
    }

    if (operations.length > 0)
      await MongoResourcePermission.bulkWrite(operations, withSession(activeSession));
  },

  /** 按组织 pathId 替换组织 ACL，目标组织冲突时按位合并权限位。 */
  migrateOrgPermissions: async ({
    teamId,
    orgIdMap,
    session
  }: {
    teamId: string;
    orgIdMap: Map<string, string | undefined>;
    session?: ClientSession;
  }) => {
    const rows = await MongoResourcePermission.find(
      { teamId, orgId: { $exists: true } },
      undefined,
      withSession(session)
    ).lean();
    const operations: AnyBulkWriteOperation<ResourcePermissionType>[] = [];
    const rowKey = (row: { resourceType: string; resourceId?: unknown; resourceName?: unknown }) =>
      `${row.resourceType}:${String(row.resourceId ?? '')}:${String(row.resourceName ?? '')}`;
    const targetRows = new Map<string, any>(
      rows
        .filter((row) => !orgIdMap.has(String(row.orgId)))
        .map((row) => [`${rowKey(row)}:${String(row.orgId)}`, row])
    );

    for (const row of rows) {
      if (!orgIdMap.has(String(row.orgId))) continue;
      const newOrgId = orgIdMap.get(String(row.orgId));
      if (newOrgId === undefined) {
        operations.push({ deleteOne: { filter: { _id: row._id } } });
        continue;
      }

      const targetKey = `${rowKey(row)}:${newOrgId}`;
      const target = targetRows.get(targetKey);
      if (target && String(target._id) !== String(row._id)) {
        const mergedPermission = sumPer(target.permission, row.permission) ?? NullRoleVal;
        operations.push({ deleteOne: { filter: { _id: row._id } } });
        operations.push({
          updateOne: {
            filter: { _id: target._id },
            update: { $set: { permission: mergedPermission } }
          }
        });
        target.permission = mergedPermission;
      } else {
        operations.push({
          updateOne: {
            filter: { _id: row._id },
            update: { $set: { orgId: newOrgId } }
          }
        });
        targetRows.set(targetKey, { ...row, orgId: newOrgId });
      }
    }

    if (operations.length > 0)
      await MongoResourcePermission.bulkWrite(operations, withSession(session));
  }
};
