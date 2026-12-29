import { runTransactionalReadPair } from '@fastgpt/dal/db/base';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbBoundedDeleteBudgetError, DbConfigurationError } from '@fastgpt/dal/db/errors';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import {
  resolveResourceTypeScopeFilter,
  resourceTypeScopeMatches,
  type ResourcePermissionPatchWriteInput,
  type ResourcePermissionRepository,
  type ResourcePermissionRowMutationWriteInput
} from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import {
  resolveTransactionDialect,
  runInTransaction,
  unwrapNativeDbSession
} from '@fastgpt/dal/db/transaction';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { AppRolePerMap } from '@fastgpt/global/support/permission/app/constant';
import type {
  CollaboratorIdType,
  CollaboratorItemType
} from '@fastgpt/global/support/permission/collaborator';
import {
  CommonRolePerMap,
  NullRoleVal,
  OwnerPermissionVal,
  OwnerRoleVal,
  PerResourceTypeEnum
} from '@fastgpt/global/support/permission/constant';
import { calculatePermissionByRole } from '@fastgpt/global/support/permission/controller';
import { ToolSecretRolePerMap } from '@fastgpt/global/support/permission/toolSecret/constant';
import type { PermissionValueType, RolePerMapType } from '@fastgpt/global/support/permission/type';
import { TeamRolePerMap } from '@fastgpt/global/support/permission/user/constant';
import {
  checkRoleUpdateConflict,
  getCollaboratorId,
  sumPer
} from '@fastgpt/global/support/permission/utils';
import type { SyncChildrenPermissionResourceType } from './inheritPermission';
import {
  clearMemberModelsCache,
  MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS,
  MemberModelsCacheDeleteBudgetError,
  runWithMemberModelsCacheBudgetRecovery
} from './model/cache';
import {
  calculateInheritedResourceCollaborators,
  createInheritedResourceCollaboratorCalculator,
  mergeResourceCollaborators,
  shouldInheritResourcePermission,
  toInheritedCollaborators
} from './resourcePermissionPolicy';

export type ResourcePermissionMatchLogic = 'or' | 'and';

export type FindResourceKeysByCollaboratorsPermissionProps = {
  teamId: string;
  resourceType: PerResourceTypeEnum;
  tmbId: string;
  groupIds: string[];
  orgIds: string[];
  permission: PermissionValueType;
  matchLogic: ResourcePermissionMatchLogic;
  personalPermissionPriority: boolean;
  rolePerMap?: RolePerMapType;
  tx?: DbSession;
  useReadReplica?: boolean;
};

export type ResourceTreePermissionDescendant = Pick<
  SyncChildrenPermissionResourceType,
  '_id' | 'parentId' | 'inheritPermission'
>;

/** 资源树权限同步端口（DB 无关）：由已迁移领域仓储注入，替代裸 Mongoose `Model`。 */
export type ResourceTreePermissionAdapter = {
  /** 适配器回调访问的仓储 Token，供自开事务与会话校验合并推导方言。 */
  txRepos?: readonly DialectAwareRepoToken[];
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

/** 资源树权限来源：统一由已迁移领域仓储注入 `resourceTreeAdapter`。 */
export type ResourceTreePermissionSource = {
  resourceTreeAdapter: ResourceTreePermissionAdapter;
};

export type WritableResourceTreePermissionSource = {
  resourceTreeAdapter: WritableResourceTreePermissionAdapter;
};

const RESOURCE_PERMISSION_BASE_REPOS = [ResourcePermissionRepoToken] as const;
// 同方言下涉及模型权限的写入会由 clearMemberModelsCache 在同一事务内注入并写入 TmpDataRepoToken；
// TmpDataRepoToken 已适配双引擎，仅在触及模型缓存的路径中显式声明以对齐 DAL §4.2 且不影响非模型路径。
const RESOURCE_PERMISSION_WITH_MODEL_CACHE_REPOS = [
  ResourcePermissionRepoToken,
  TmpDataRepoToken
] as const;

const resolvePermissionTxRepos = (
  includeModelCacheInvalidation = false
): readonly DialectAwareRepoToken[] =>
  includeModelCacheInvalidation
    ? RESOURCE_PERMISSION_WITH_MODEL_CACHE_REPOS
    : RESOURCE_PERMISSION_BASE_REPOS;

const mergePermissionTxRepos = (
  baseRepos: readonly DialectAwareRepoToken[],
  extraRepos?: readonly DialectAwareRepoToken[]
): readonly DialectAwareRepoToken[] => {
  if (!extraRepos || extraRepos.length === 0) {
    return baseRepos;
  }
  return Array.from(new Set([...baseRepos, ...extraRepos]));
};

/**
 * 权限域事务会话校验单一入口（同步断言，`fastgpt/no-parallel-tx-session` 已识别 `assertDbSession`）：
 * - 传入 `operationName` 时为必填模式：缺省 `tx` 抛出 `${operationName} requires tx`，并校验方言与数据源；
 * - 省略 `operationName` 时为可选模式：`tx === undefined` 放行，否则校验方言与数据源一致。
 */
export const assertDbSession = ({
  tx,
  operationName,
  repos = RESOURCE_PERMISSION_BASE_REPOS
}: {
  tx?: DbSession;
  operationName?: string;
  repos?: readonly DialectAwareRepoToken[];
}): void => {
  if (operationName !== undefined) {
    if (!tx) {
      throw new DbConfigurationError(`${operationName} requires tx`);
    }
  } else if (tx === undefined) {
    return;
  }

  unwrapNativeDbSession(tx, {
    dialect: resolveTransactionDialect(repos),
    datasource: 'main'
  });
};

const runWithValidatedPermissionTx = <T>({
  tx,
  includeModelCacheInvalidation = false,
  extraRepos,
  fn
}: {
  tx?: DbSession;
  includeModelCacheInvalidation?: boolean;
  extraRepos?: readonly DialectAwareRepoToken[];
  fn: (activeTx: DbSession) => Promise<T>;
}): Promise<T> => {
  if (tx !== undefined) {
    return fn(tx);
  }
  const runTx = () =>
    runInTransaction(fn, {
      repos: mergePermissionTxRepos(
        resolvePermissionTxRepos(includeModelCacheInvalidation),
        extraRepos
      )
    });
  return includeModelCacheInvalidation ? runWithMemberModelsCacheBudgetRecovery(runTx) : runTx();
};

/** 若外层已传入有效 `tx` 则校验后直接复用，否则按涉及仓储自动推导方言开启事务。 */
export const runWithResourcePermissionTx = <T>({
  tx,
  includeModelCacheInvalidation = false,
  fn
}: {
  tx?: DbSession;
  includeModelCacheInvalidation?: boolean;
  fn: (activeTx: DbSession) => Promise<T>;
}): Promise<T> => {
  assertDbSession({ tx, repos: resolvePermissionTxRepos(includeModelCacheInvalidation) });
  return runWithValidatedPermissionTx({ tx, includeModelCacheInvalidation, fn });
};

const resolveResourceTreeAdapter = ({
  resourceTreeAdapter,
  operationName
}: {
  resourceTreeAdapter?: ResourceTreePermissionAdapter;
  operationName: string;
}): ResourceTreePermissionAdapter => {
  if (resourceTreeAdapter === undefined) {
    throw new Error(`${operationName} requires resourceTreeAdapter`);
  }
  return resourceTreeAdapter;
};

const resolveWritableResourceTreeAdapter = ({
  resourceTreeAdapter,
  operationName
}: {
  resourceTreeAdapter?: WritableResourceTreePermissionAdapter;
  operationName: string;
}): WritableResourceTreePermissionAdapter => {
  const adapter = resolveResourceTreeAdapter({
    resourceTreeAdapter,
    operationName
  });
  if (typeof adapter.setInheritPermission !== 'function') {
    throw new Error(`${operationName} requires resourceTreeAdapter.setInheritPermission`);
  }
  return adapter as WritableResourceTreePermissionAdapter;
};

const intersectSets = (sets: Set<string>[]): Set<string> => {
  if (sets.length === 0) return new Set<string>();
  const [first, ...rest] = sets;
  return new Set(Array.from(first).filter((key) => rest.every((set) => set.has(key))));
};

const differenceSets = (left: Set<string>, right: Set<string>): Set<string> =>
  new Set(Array.from(left).filter((key) => !right.has(key)));

const getRolePerMapForType = (type: PerResourceTypeEnum): RolePerMapType =>
  type === PerResourceTypeEnum.app
    ? AppRolePerMap
    : type === PerResourceTypeEnum.team
      ? TeamRolePerMap
      : type === PerResourceTypeEnum.toolSecret
        ? ToolSecretRolePerMap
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

const buildAclResourceKey = (row: {
  resourceType: string;
  resourceId?: string;
  resourceName?: string;
}): string =>
  `${row.resourceType}:${row.resourceId ? normalizeEntityId(row.resourceId) : ''}:${row.resourceName ?? ''}`;

const normalizeCollaboratorId = (collaborator: CollaboratorIdType): CollaboratorIdType => {
  const hasTmb = 'tmbId' in collaborator && collaborator.tmbId !== undefined;
  const hasGroup = 'groupId' in collaborator && collaborator.groupId !== undefined;
  const hasOrg = 'orgId' in collaborator && collaborator.orgId !== undefined;
  if (Number(hasTmb) + Number(hasGroup) + Number(hasOrg) !== 1) {
    return collaborator;
  }
  if (hasTmb) return { tmbId: String(collaborator.tmbId) };
  if (hasGroup) return { groupId: String(collaborator.groupId) };
  return { orgId: String(collaborator.orgId) };
};

const normalizeCollaboratorItem = (item: CollaboratorItemType): CollaboratorItemType => ({
  ...normalizeCollaboratorId(item),
  permission: item.permission
});

/** 判断本次 ACL 写操作作用域是否包含模型权限（与仓储 `deleteCollaborator` 共用同一优先级判定）。 */
const affectsModelResourcePermission = (params: {
  resourceType?: PerResourceTypeEnum | readonly PerResourceTypeEnum[];
  excludeResourceType?: PerResourceTypeEnum | readonly PerResourceTypeEnum[];
}): boolean =>
  resourceTypeScopeMatches(resolveResourceTypeScopeFilter(params), PerResourceTypeEnum.model);

export type InvalidateMemberModelsCacheFn = (params: {
  teamId: string;
  tx?: DbSession;
  maxRows?: number;
}) => Promise<unknown>;

const defaultInvalidateMemberModelsCache: InvalidateMemberModelsCacheFn = async ({
  teamId,
  tx,
  maxRows
}) => {
  if (tx !== undefined) {
    return clearMemberModelsCache({
      teamId,
      tx,
      ...(maxRows !== undefined ? { maxRows } : {})
    });
  }
  return clearMemberModelsCache({ teamId });
};

export type ResourcePermissionServiceDeps = {
  resourcePermissionRepo?: ResourcePermissionRepository;
  invalidateMemberModelsCache?: InvalidateMemberModelsCacheFn;
};

/**
 * 资源权限领域服务：
 * 承载权限位映射、资源树继承传播、协作者转移与组织权限迁移等核心领域编排，
 * 所有持久化访问均通过 DB 无关的 `ResourcePermissionRepository` 完成。
 */
export class ResourcePermissionService {
  private readonly injectedRepo?: ResourcePermissionRepository;
  private readonly invalidateMemberModelsCache: InvalidateMemberModelsCacheFn;

  constructor(deps: ResourcePermissionServiceDeps = {}) {
    this.injectedRepo = deps.resourcePermissionRepo;
    this.invalidateMemberModelsCache =
      deps.invalidateMemberModelsCache ?? defaultInvalidateMemberModelsCache;
  }

  private get resourcePermissionRepo(): ResourcePermissionRepository {
    return this.injectedRepo ?? injectRepo(ResourcePermissionRepoToken);
  }

  private async invalidateModelAuthCacheIfNeeded({
    teamId,
    resourceType,
    excludeResourceType,
    tx
  }: {
    teamId: string;
    resourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
    excludeResourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
    tx?: DbSession;
  }): Promise<void> {
    if (!affectsModelResourcePermission({ resourceType, excludeResourceType })) return;
    await this.invalidateMemberModelsCache({ teamId, tx });
  }

  /**
   * 查询成员对资源拥有指定权限位的资源标识。
   * ACL 中保存的是 role 位，查询先转换为满足目标权限位的 role 掩码；
   * 个人优先时，存在个人 ACL 的资源不会再用 group/org ACL 补权。
   */
  async findResourceKeysByCollaboratorsPermission({
    teamId,
    resourceType,
    tmbId,
    groupIds,
    orgIds,
    permission,
    matchLogic,
    personalPermissionPriority,
    rolePerMap,
    tx,
    useReadReplica
  }: FindResourceKeysByCollaboratorsPermissionProps): Promise<string[]> {
    if (permission === OwnerPermissionVal) {
      throw new Error('Owner permission must be checked through owner authorization');
    }
    if (matchLogic !== 'or' && matchLogic !== 'and') {
      throw new Error(`Unsupported permission match logic: ${matchLogic}`);
    }
    if (
      ![
        PerResourceTypeEnum.app,
        PerResourceTypeEnum.dataset,
        PerResourceTypeEnum.agentSkill,
        // 模型权限已切换到稳定 ID；4163 前旧 resourceName 暂时失效是已接受的迁移窗口语义。
        PerResourceTypeEnum.model,
        PerResourceTypeEnum.toolSecret
      ].includes(resourceType)
    ) {
      throw new Error(`Resource type ${resourceType} does not support resource list queries`);
    }
    if (!Number.isSafeInteger(permission) || permission <= 0) {
      throw new Error('Permission mask must be a positive safe integer');
    }

    const permissionBits: number[] = [];
    let remaining = permission;
    let bit = 1;
    while (remaining > 0) {
      if (remaining % 2 === 1) permissionBits.push(bit);
      remaining = Math.floor(remaining / 2);
      bit *= 2;
    }

    const effectiveRolePerMap =
      rolePerMap ??
      (resourceType === PerResourceTypeEnum.app
        ? AppRolePerMap
        : resourceType === PerResourceTypeEnum.toolSecret
          ? ToolSecretRolePerMap
          : CommonRolePerMap);
    const roleMasks = permissionBits.map((permissionBit) => {
      const roleMask = Array.from(effectiveRolePerMap.entries()).reduce(
        (mask, [role, rolePermission]) =>
          (rolePermission & permissionBit) === permissionBit ? mask | role : mask,
        0
      );
      if (roleMask === 0) {
        throw new Error(`Permission bit ${permissionBit} is not supported by common roles`);
      }
      return roleMask;
    });

    const normalizedTeamId = String(teamId);
    const normalizedTmbId = String(tmbId);
    const normalizedGroupIds = groupIds.map(String);
    const normalizedOrgIds = orgIds.map(String);

    const queryIds = async ({
      queryTmbId,
      queryGroupIds,
      queryOrgIds,
      roleMask
    }: {
      queryTmbId?: string;
      queryGroupIds?: readonly string[];
      queryOrgIds?: readonly string[];
      roleMask?: number;
    }): Promise<Set<string>> => {
      const bitMatchMode =
        roleMask !== undefined && (roleMask & (roleMask - 1)) === 0 ? 'all' : 'any';
      const ids = await this.resourcePermissionRepo.findDistinctResourceIdsByCollaborators({
        teamId: normalizedTeamId,
        resourceType,
        tmbId: queryTmbId,
        groupIds: queryGroupIds,
        orgIds: queryOrgIds,
        roleMask,
        bitMatchMode,
        tx,
        useReadReplica
      });
      return new Set(ids);
    };

    const findMatchedKeys = async ({
      queryTmbId,
      queryGroupIds,
      queryOrgIds
    }: {
      queryTmbId?: string;
      queryGroupIds?: readonly string[];
      queryOrgIds?: readonly string[];
    }): Promise<Set<string>> => {
      if (matchLogic === 'or') {
        return queryIds({
          queryTmbId,
          queryGroupIds,
          queryOrgIds,
          roleMask: roleMasks.reduce((mask, role) => mask | role, 0)
        });
      }

      if (roleMasks.length === 1) {
        return queryIds({
          queryTmbId,
          queryGroupIds,
          queryOrgIds,
          roleMask: roleMasks[0]
        });
      }

      if (roleMasks.length === 2) {
        const [firstSet, secondSet] = await runTransactionalReadPair({
          tx,
          runFirst: () =>
            queryIds({
              queryTmbId,
              queryGroupIds,
              queryOrgIds,
              roleMask: roleMasks[0]
            }),
          runSecond: () =>
            queryIds({
              queryTmbId,
              queryGroupIds,
              queryOrgIds,
              roleMask: roleMasks[1]
            })
        });
        return intersectSets([firstSet, secondSet]);
      }

      const sets: Set<string>[] = [];
      for (const roleMask of roleMasks) {
        sets.push(await queryIds({ queryTmbId, queryGroupIds, queryOrgIds, roleMask }));
      }
      return intersectSets(sets);
    };

    if (!personalPermissionPriority) {
      return Array.from(
        await findMatchedKeys({
          queryTmbId: normalizedTmbId,
          queryGroupIds: normalizedGroupIds,
          queryOrgIds: normalizedOrgIds
        })
      );
    }

    const [[personalResourceKeys, personalMatchedResourceKeys], groupAndOrgMatchedResourceKeys] =
      await runTransactionalReadPair({
        tx,
        runFirst: () =>
          runTransactionalReadPair({
            tx,
            runFirst: () => queryIds({ queryTmbId: normalizedTmbId }),
            runSecond: () => findMatchedKeys({ queryTmbId: normalizedTmbId })
          }),
        runSecond: () =>
          findMatchedKeys({
            queryGroupIds: normalizedGroupIds,
            queryOrgIds: normalizedOrgIds
          })
      });

    return Array.from(
      new Set([
        ...personalMatchedResourceKeys,
        ...differenceSets(groupAndOrgMatchedResourceKeys, personalResourceKeys)
      ])
    );
  }

  /** 替换团队 ACL，兼容历史团队行的 resourceId 缺失或为 null。 */
  async replaceTeamCollaborators({
    teamId,
    collaborators,
    tx
  }: {
    teamId: string;
    collaborators: CollaboratorItemType[];
    tx?: DbSession;
  }): Promise<void> {
    await runWithResourcePermissionTx({
      tx,
      fn: (activeTx) =>
        this.resourcePermissionRepo.replaceTeam({
          teamId: String(teamId),
          collaborators: collaborators.map(normalizeCollaboratorItem),
          tx: activeTx
        })
    });
  }

  /** 更新团队中的单个成员、组织或用户组权限。 */
  async updateTeamCollaborator({
    teamId,
    collaborator,
    permission,
    tx
  }: {
    teamId: string;
    collaborator: CollaboratorIdType;
    permission: number;
    tx?: DbSession;
  }): Promise<void> {
    await runWithResourcePermissionTx({
      tx,
      fn: (activeTx) =>
        this.resourcePermissionRepo.upsertCollaborator({
          teamId: String(teamId),
          resourceType: PerResourceTypeEnum.team,
          collaborator: normalizeCollaboratorId(collaborator),
          permission,
          tx: activeTx
        })
    });
  }

  /** 为多个资源授予同一协作者权限，常用于 owner 转移后的资源补权。 */
  async grantCollaboratorOnResources({
    teamId,
    resourceTypes,
    resourceIds,
    collaborator,
    permission,
    tx
  }: {
    teamId: string;
    resourceTypes: PerResourceTypeEnum[];
    resourceIds: string[];
    collaborator: CollaboratorIdType;
    permission: number;
    tx?: DbSession;
  }): Promise<void> {
    const touchesModel = affectsModelResourcePermission({ resourceType: resourceTypes });
    assertDbSession({ tx, repos: resolvePermissionTxRepos(touchesModel) });
    if (resourceIds.length === 0 || resourceTypes.length === 0) return;

    const normalizedTeamId = String(teamId);
    const normalizedCollaborator = normalizeCollaboratorId(collaborator);
    const entries = resourceIds.map((resourceId) => ({
      resourceId: String(resourceId),
      collaborator: normalizedCollaborator,
      permission
    }));

    await runWithValidatedPermissionTx({
      tx,
      includeModelCacheInvalidation: touchesModel,
      fn: async (activeTx) => {
        for (const resourceType of resourceTypes) {
          await this.resourcePermissionRepo.upsertResourceCollaborators({
            teamId: normalizedTeamId,
            resourceType,
            entries,
            tx: activeTx
          });
        }
        await this.invalidateModelAuthCacheIfNeeded({
          teamId: normalizedTeamId,
          resourceType: resourceTypes,
          tx: activeTx
        });
      }
    });
  }

  /** 删除成员、组织或用户组在团队及资源上的 ACL，返回删除条数。 */
  async deleteCollaboratorPermissions({
    teamId,
    collaborator,
    resourceType,
    excludeResourceType,
    resourceIds,
    tx
  }: {
    teamId?: string;
    collaborator: CollaboratorIdType;
    resourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
    excludeResourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
    resourceIds?: string[];
    tx?: DbSession;
  }): Promise<number> {
    const normalizedTeamId = teamId !== undefined ? normalizeEntityId(String(teamId)) : undefined;
    const normalizedCollaborator = normalizeCollaboratorId(collaborator);
    const normalizedResourceIds = resourceIds?.map(String);
    const touchesModel = affectsModelResourcePermission({ resourceType, excludeResourceType });

    return runWithResourcePermissionTx({
      tx,
      includeModelCacheInvalidation: touchesModel,
      fn: async (activeTx) => {
        const affectedModelTeamIds =
          touchesModel && normalizedTeamId === undefined
            ? await this.resourcePermissionRepo.findDistinctTeamIdsByCollaborator({
                collaborator: normalizedCollaborator,
                resourceType: PerResourceTypeEnum.model,
                resourceIds: normalizedResourceIds,
                tx: activeTx
              })
            : undefined;

        const deletedCount = await this.resourcePermissionRepo.deleteCollaborator({
          teamId: normalizedTeamId,
          collaborator: normalizedCollaborator,
          resourceType,
          excludeResourceType,
          resourceIds: normalizedResourceIds,
          tx: activeTx
        });
        if (deletedCount > 0 && touchesModel) {
          if (normalizedTeamId !== undefined) {
            await this.invalidateMemberModelsCache({
              teamId: normalizedTeamId,
              tx: activeTx
            });
          } else if (affectedModelTeamIds && affectedModelTeamIds.length > 0) {
            // 跨多团队删除共享同一笔事务的累计缓存删除预算，任一轮超限或耗尽后仍有待清理团队时携带全量受影响团队 ID 回滚。
            let remainingBudget = MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS;
            const buildExceededError = (cause?: DbBoundedDeleteBudgetError) =>
              new MemberModelsCacheDeleteBudgetError({
                teamIds: affectedModelTeamIds,
                cause:
                  cause ??
                  new DbBoundedDeleteBudgetError({
                    table: 'tmp_datas',
                    maxRows: MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS,
                    message: `Cumulative member models cache delete exceeded transaction budget (${MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS}); aborting transaction so no partial writes commit.`
                  })
              });

            for (const affectedTeamId of affectedModelTeamIds) {
              if (remainingBudget <= 0) {
                throw buildExceededError();
              }
              try {
                const result = await this.invalidateMemberModelsCache({
                  teamId: affectedTeamId,
                  tx: activeTx,
                  maxRows: remainingBudget
                });
                const deletedCacheCount =
                  typeof result === 'object' &&
                  result !== null &&
                  'deletedCount' in result &&
                  typeof result.deletedCount === 'number'
                    ? result.deletedCount
                    : 0;
                remainingBudget -= deletedCacheCount;
                if (remainingBudget < 0) {
                  throw buildExceededError();
                }
              } catch (error) {
                if (error instanceof MemberModelsCacheDeleteBudgetError) {
                  throw buildExceededError(
                    error.cause instanceof DbBoundedDeleteBudgetError ? error.cause : error
                  );
                }
                if (error instanceof DbBoundedDeleteBudgetError) {
                  throw buildExceededError(error);
                }
                throw error;
              }
            }
          }
        }
        return deletedCount;
      }
    });
  }

  /**
   * 转移成员 ACL，同一资源已有目标成员或继承权限时按位合并且不降级。
   * 传入 `newTmbInheritedCollaborators` 时，若接收人通过组/组织继承已覆盖源权限则保留继承关系不写个人行。
   */
  async transferTmbPermissions({
    teamId,
    oldTmbId,
    newTmbId,
    resourceType,
    resourceIds,
    newTmbInheritedCollaborators,
    onRowError,
    tx
  }: {
    teamId: string;
    oldTmbId: string;
    newTmbId: string;
    resourceType?: PerResourceTypeEnum | PerResourceTypeEnum[];
    resourceIds?: string[];
    newTmbInheritedCollaborators?: CollaboratorIdType[];
    onRowError?: 'strict' | 'skip';
    tx?: DbSession;
  }): Promise<void> {
    const resourceTypes =
      resourceType !== undefined
        ? Array.isArray(resourceType)
          ? resourceType
          : [resourceType]
        : undefined;
    const touchesModel = affectsModelResourcePermission({ resourceType: resourceTypes });
    assertDbSession({ tx, repos: resolvePermissionTxRepos(touchesModel) });
    const normalizedTeamId = String(teamId);
    const normalizedResourceIds = resourceIds?.map(String);
    const normalizedOldTmbId = normalizeEntityId(String(oldTmbId));
    const normalizedNewTmbId = normalizeEntityId(String(newTmbId));
    if (normalizedOldTmbId === normalizedNewTmbId) return;

    await runWithValidatedPermissionTx({
      tx,
      includeModelCacheInvalidation: touchesModel,
      fn: async (activeTx) => {
        const rows = await this.resourcePermissionRepo.listByTeamAndTmbs({
          teamId: normalizedTeamId,
          tmbIds: [normalizedOldTmbId, normalizedNewTmbId],
          ...(resourceTypes !== undefined ? { resourceTypes } : {}),
          ...(normalizedResourceIds !== undefined ? { resourceIds: normalizedResourceIds } : {}),
          onRowError,
          tx: activeTx
        });

        const oldRows = rows.filter(
          (row) => row.tmbId !== undefined && normalizeEntityId(row.tmbId) === normalizedOldTmbId
        );
        if (oldRows.length === 0) return;

        const newRowMap = new Map(
          rows
            .filter(
              (row) =>
                row.tmbId !== undefined && normalizeEntityId(row.tmbId) === normalizedNewTmbId
            )
            .map((row) => [buildAclResourceKey(row), row])
        );

        // 针对接收人无个人 ACL 的非模型资源，批量读取其成员组/组织继承权限，防止个人 ACL 覆盖规则导致降级。
        // 模型鉴权为 tmb/group/直属组织纯并集、个人行不覆盖继承权限，因此不参与继承覆盖裁剪。
        const inheritedPermissionMap = new Map<string, PermissionValueType>();
        const inheritedCollaborators = (newTmbInheritedCollaborators ?? []).map(
          normalizeCollaboratorId
        );
        if (inheritedCollaborators.length > 0) {
          const resourceIdsByType = new Map<PerResourceTypeEnum, Set<string>>();
          const nullResourceIdTypes = new Set<PerResourceTypeEnum>();

          for (const oldRow of oldRows) {
            if (oldRow.permission === NullRoleVal) continue;
            if (oldRow.resourceType === PerResourceTypeEnum.model) continue;
            if (newRowMap.has(buildAclResourceKey(oldRow))) continue;

            if (oldRow.resourceId !== undefined) {
              const ids = resourceIdsByType.get(oldRow.resourceType) ?? new Set<string>();
              ids.add(normalizeEntityId(oldRow.resourceId));
              resourceIdsByType.set(oldRow.resourceType, ids);
            } else {
              nullResourceIdTypes.add(oldRow.resourceType);
            }
          }

          const mergeInheritedPermission = (key: string, permission: PermissionValueType) => {
            inheritedPermissionMap.set(
              key,
              sumPer(inheritedPermissionMap.get(key) ?? NullRoleVal, permission) ?? NullRoleVal
            );
          };

          // 活跃事务内同一会话严禁并发查询，按资源类型顺序分批读取。
          for (const [type, idSet] of resourceIdsByType.entries()) {
            const inheritedRows =
              await this.resourcePermissionRepo.findByResourceIdsAndCollaborators({
                teamId: normalizedTeamId,
                resourceType: type,
                resourceIds: Array.from(idSet),
                collaborators: inheritedCollaborators,
                tx: activeTx
              });
            for (const row of inheritedRows) {
              mergeInheritedPermission(
                buildAclResourceKey({ resourceType: type, resourceId: row.resourceId }),
                row.permission
              );
            }
          }

          for (const type of nullResourceIdTypes) {
            const inheritedRows = await this.resourcePermissionRepo.findByCollaborators({
              teamId: normalizedTeamId,
              resourceType: type,
              collaborators: inheritedCollaborators,
              tx: activeTx
            });
            for (const row of inheritedRows) {
              mergeInheritedPermission(buildAclResourceKey(row), row.permission);
            }
          }
        }

        const operations: ResourcePermissionRowMutationWriteInput[] = [];

        for (const oldRow of oldRows) {
          // 显式空权限（0）仅代表旧成员被单独拒绝，不能转移成接收人的个人拒绝记录而覆盖其组/组织权限。
          if (oldRow.permission === NullRoleVal) {
            operations.push({ action: 'delete', id: oldRow._id });
            continue;
          }

          const key = buildAclResourceKey(oldRow);
          const newRow = newRowMap.get(key);
          if (newRow !== undefined) {
            // 使用 sumPer 避免 OwnerRoleVal（0xFFFFFFFF）在 JS 有符号按位或时溢出为 -1。
            const mergedPermission = sumPer(oldRow.permission, newRow.permission) ?? NullRoleVal;
            operations.push({ action: 'delete', id: oldRow._id });
            if (mergedPermission !== newRow.permission) {
              operations.push({
                action: 'updatePermission',
                id: newRow._id,
                permission: mergedPermission
              });
            }
            continue;
          }

          const inheritedPermission = inheritedPermissionMap.get(key) ?? NullRoleVal;
          const rolePerMap = getRolePerMapForType(oldRow.resourceType);
          const inheritedEffective =
            inheritedPermission !== NullRoleVal
              ? calculatePermissionByRole({ role: inheritedPermission, rolePerMap })
              : NullRoleVal;
          const sourceEffective = calculatePermissionByRole({
            role: oldRow.permission,
            rolePerMap
          });
          const sourceUnknownBits = getUnknownRoleBits(oldRow.permission, rolePerMap);
          const inheritedUnknownBits = getUnknownRoleBits(inheritedPermission, rolePerMap);

          if (
            inheritedPermission !== NullRoleVal &&
            sumPer(sourceEffective, inheritedEffective) === inheritedEffective &&
            (sourceUnknownBits & ~inheritedUnknownBits) >>> 0 === 0
          ) {
            // 接收人通过组/组织继承的有效能力（及未知存储位）已完全覆盖离职成员所授角色，
            // 直接删源行并保留组/组织继承，避免把继承角色固化到个人 ACL。
            operations.push({ action: 'delete', id: oldRow._id });
          } else {
            const mergedPermission = sumPer(oldRow.permission, inheritedPermission) ?? NullRoleVal;
            operations.push({
              action: 'reassignTmb',
              id: oldRow._id,
              tmbId: normalizedNewTmbId,
              ...(mergedPermission !== oldRow.permission ? { permission: mergedPermission } : {})
            });
          }
        }

        if (operations.length > 0) {
          await this.resourcePermissionRepo.applyRowMutations({
            teamId: normalizedTeamId,
            operations,
            tx: activeTx
          });
          if (oldRows.some((row) => row.resourceType === PerResourceTypeEnum.model)) {
            await this.invalidateMemberModelsCache({
              teamId: normalizedTeamId,
              tx: activeTx
            });
          }
        }
      }
    });
  }

  /** 根据组织同步结果迁移 ACL，目标组织冲突时按位合并权限位。 */
  async migrateOrgPermissions({
    teamId,
    orgIdMap,
    tx
  }: {
    teamId: string;
    orgIdMap: Map<string, string | undefined>;
    tx?: DbSession;
  }): Promise<void> {
    const normalizedTeamId = String(teamId);
    const normalizedOrgIdMap = new Map<string, string | undefined>(
      Array.from(orgIdMap.entries(), ([oldOrgId, newOrgId]) => [
        normalizeEntityId(String(oldOrgId)),
        newOrgId !== undefined ? normalizeEntityId(String(newOrgId)) : undefined
      ])
    );

    await runWithResourcePermissionTx({
      tx,
      includeModelCacheInvalidation: true,
      fn: async (activeTx) => {
        const rows = await this.resourcePermissionRepo.listOrgRowsByTeam({
          teamId: normalizedTeamId,
          tx: activeTx
        });

        const operations: ResourcePermissionRowMutationWriteInput[] = [];
        let hasModelMutation = false;
        const targetRows = new Map<string, { _id: string; permission: number }>(
          rows
            .filter((row) => row.orgId !== undefined && !normalizedOrgIdMap.has(row.orgId))
            .map((row) => [
              `${buildAclResourceKey(row)}:${row.orgId}`,
              { _id: row._id, permission: row.permission }
            ])
        );

        for (const row of rows) {
          if (row.orgId === undefined || !normalizedOrgIdMap.has(row.orgId)) continue;
          if (row.resourceType === PerResourceTypeEnum.model) {
            hasModelMutation = true;
          }
          const newOrgId = normalizedOrgIdMap.get(row.orgId);
          if (newOrgId === undefined) {
            operations.push({ action: 'delete', id: row._id });
            continue;
          }

          const targetKey = `${buildAclResourceKey(row)}:${newOrgId}`;
          const target = targetRows.get(targetKey);
          if (target !== undefined && target._id !== row._id) {
            const mergedPermission = sumPer(target.permission, row.permission) ?? NullRoleVal;
            operations.push({ action: 'delete', id: row._id });
            operations.push({
              action: 'updatePermission',
              id: target._id,
              permission: mergedPermission
            });
            target.permission = mergedPermission;
          } else {
            operations.push({
              action: 'reassignOrg',
              id: row._id,
              orgId: newOrgId
            });
            targetRows.set(targetKey, { _id: row._id, permission: row.permission });
          }
        }

        if (operations.length > 0) {
          await this.resourcePermissionRepo.applyRowMutations({
            teamId: normalizedTeamId,
            operations,
            tx: activeTx
          });
          if (hasModelMutation) {
            await this.invalidateMemberModelsCache({
              teamId: normalizedTeamId,
              tx: activeTx
            });
          }
        }
      }
    });
  }

  /** 创建资源的完整 ACL：父级快照作为继承部分，创建者作为子级 owner。 */
  async createResourcePermissions({
    resource,
    resourceType,
    tmbId,
    parentResourceType,
    parentResourceId,
    tx
  }: {
    resource: SyncChildrenPermissionResourceType;
    resourceType: PerResourceTypeEnum;
    tmbId: string;
    /** 跨类型父级覆盖（根 collection → dataset）。缺省时父级 = resource.parentId（同类型）。 */
    parentResourceType?: PerResourceTypeEnum;
    parentResourceId?: string;
    tx?: DbSession;
  }): Promise<void> {
    const normalizedTeamId = String(resource.teamId);
    const normalizedResourceId = String(resource._id);
    const normalizedTmbId = String(tmbId);
    const effectiveParentId = parentResourceId ?? resource.parentId;

    await runWithResourcePermissionTx({
      tx,
      includeModelCacheInvalidation: affectsModelResourcePermission({ resourceType }),
      fn: async (activeTx) => {
        const parentCollaborators =
          effectiveParentId && shouldInheritResourcePermission(resource.inheritPermission)
            ? await this.resourcePermissionRepo.findByResource({
                teamId: normalizedTeamId,
                resourceType: parentResourceType ?? resourceType,
                resourceId: String(effectiveParentId),
                tx: activeTx
              })
            : [];

        const collaborators = mergeResourceCollaborators({
          parentCollaborators,
          childCollaborators: [{ tmbId: normalizedTmbId, permission: OwnerRoleVal }]
        });

        await this.resourcePermissionRepo.replaceResource({
          teamId: normalizedTeamId,
          resourceType,
          resourceId: normalizedResourceId,
          collaborators,
          tx: activeTx
        });
        await this.invalidateModelAuthCacheIfNeeded({
          teamId: normalizedTeamId,
          resourceType,
          tx: activeTx
        });
      }
    });
  }

  /** 在已校验来源与事务边界后按层传播资源树 ACL 变更。 */
  private async propagateResourceTreePermissions({
    resource,
    adapter,
    resourceType,
    oldParentCollaborators,
    newParentCollaborators,
    stopResourceIds,
    activeTx
  }: {
    resource: SyncChildrenPermissionResourceType;
    adapter: ResourceTreePermissionAdapter;
    resourceType: PerResourceTypeEnum;
    oldParentCollaborators: CollaboratorItemType[];
    newParentCollaborators: CollaboratorItemType[];
    stopResourceIds?: ReadonlySet<string>;
    activeTx: DbSession;
  }): Promise<void> {
    const normalizedTeamId = String(resource.teamId);
    const normalizedResourceId = String(resource._id);
    const normalizedOldParentCollaborators = oldParentCollaborators.map(normalizeCollaboratorItem);
    const normalizedNewParentCollaborators = newParentCollaborators.map(normalizeCollaboratorItem);
    const oldInheritedCollaborators = toInheritedCollaborators(normalizedOldParentCollaborators);
    const newInheritedCollaborators = toInheritedCollaborators(normalizedNewParentCollaborators);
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
        return (
          oldParentPermissions.get(collaboratorId) !== newParentPermissions.get(collaboratorId)
        );
      }
    );
    const affectedCollaboratorIds = affectedCollaborators.map(
      ({ permission: _, ...collaborator }) => collaborator
    );
    const affectedCollaboratorIdSet = new Set(affectedCollaborators.map(getCollaboratorId));
    const oldAffectedParentCollaborators = normalizedOldParentCollaborators.filter((collaborator) =>
      affectedCollaboratorIdSet.has(getCollaboratorId(collaborator))
    );
    const newAffectedParentCollaborators = normalizedNewParentCollaborators.filter((collaborator) =>
      affectedCollaboratorIdSet.has(getCollaboratorId(collaborator))
    );

    if (affectedCollaborators.length === 0) {
      return;
    }

    // Collection 的 parentId 索引以 datasetId 为前缀；固定根的范围并复用于每层查询。
    const collectionDatasetId = await (async () => {
      if (resourceType !== PerResourceTypeEnum.collection) return undefined;
      const datasetId =
        resource.datasetId ??
        (await adapter.findCollectionDatasetId?.({
          teamId: normalizedTeamId,
          collectionId: normalizedResourceId,
          tx: activeTx
        }));
      if (!datasetId) throw new Error('Collection dataset not found');
      return String(datasetId);
    })();

    const allDescendantIds: string[] = [];
    const descendantNodes: ResourceTreePermissionDescendant[] = [];
    let pendingParentIds = [normalizedResourceId];

    // 按层查询资源树，每次只查询当前 frontier 的直接子资源，避免加载整个团队资源。
    while (pendingParentIds.length > 0) {
      const children = await adapter.findDirectChildren({
        teamId: normalizedTeamId,
        datasetId: collectionDatasetId,
        parentIds: pendingParentIds,
        tx: activeTx
      });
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

    const permissionRows = await this.resourcePermissionRepo.findByResourceIdsAndCollaborators({
      teamId: normalizedTeamId,
      resourceType,
      resourceIds: allDescendantIds,
      collaborators: affectedCollaboratorIds,
      tx: activeTx
    });

    const permissionsByResource = new Map<string, CollaboratorItemType[]>();
    for (const row of permissionRows) {
      const rows = permissionsByResource.get(row.resourceId) ?? [];
      rows.push(row);
      permissionsByResource.set(row.resourceId, rows);
    }

    const calculatorsByResourceId = new Map([
      [
        normalizedResourceId,
        createInheritedResourceCollaboratorCalculator({
          oldParentCollaborators: oldAffectedParentCollaborators,
          newParentCollaborators: newAffectedParentCollaborators
        })
      ]
    ]);
    const resourceIdsWithChildren = new Set(descendantNodes.map((node) => String(node.parentId)));
    const permissionPatches: ResourcePermissionPatchWriteInput[] = [];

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
          const { permission, ...collaboratorIdObj } = newCollaborator;
          permissionPatches.push({
            resourceId,
            collaborator: collaboratorIdObj,
            action: oldCollaborator ? 'update' : 'insert',
            permission
          });
        } else if (oldCollaborator) {
          const { permission: _, ...collaboratorIdObj } = oldCollaborator;
          permissionPatches.push({
            resourceId,
            collaborator: collaboratorIdObj,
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
      await this.resourcePermissionRepo.patchResources({
        teamId: normalizedTeamId,
        resourceType,
        patches: permissionPatches,
        tx: activeTx
      });
    }
  }

  /** 按资源树传播父级 ACL，只处理启用继承的分支。 */
  async syncResourceTreePermissions({
    resource,
    resourceTreeAdapter,
    resourceType,
    oldParentCollaborators,
    newParentCollaborators,
    stopResourceIds,
    tx
  }: {
    resource: SyncChildrenPermissionResourceType;
    resourceType: PerResourceTypeEnum;
    oldParentCollaborators: CollaboratorItemType[];
    newParentCollaborators: CollaboratorItemType[];
    /** 停在这些节点之前：它们会由调用方使用各自的新快照单独同步。 */
    stopResourceIds?: ReadonlySet<string>;
    tx: DbSession;
  } & ResourceTreePermissionSource): Promise<void> {
    assertDbSession({
      tx,
      operationName: 'syncResourceTreePermissions',
      repos: mergePermissionTxRepos(
        resolvePermissionTxRepos(affectsModelResourcePermission({ resourceType })),
        resourceTreeAdapter?.txRepos
      )
    });
    const adapter = resolveResourceTreeAdapter({
      resourceTreeAdapter,
      operationName: 'syncResourceTreePermissions'
    });

    await this.propagateResourceTreePermissions({
      resource,
      adapter,
      resourceType,
      oldParentCollaborators,
      newParentCollaborators,
      stopResourceIds,
      activeTx: tx
    });
    await this.invalidateModelAuthCacheIfNeeded({
      teamId: String(resource.teamId),
      resourceType,
      tx
    });
  }

  /**
   * 更新一个资源自身 ACL，并以 old/new 快照传播到所有继承子资源。
   * 调用方必须在写入父级 ACL 前取得 oldCollaborators。
   */
  async updateResourceCollaborators({
    resource,
    resourceTreeAdapter,
    resourceType,
    oldCollaborators,
    newCollaborators,
    parentCollaborators,
    tx
  }: {
    resource: SyncChildrenPermissionResourceType;
    resourceType: PerResourceTypeEnum;
    oldCollaborators: CollaboratorItemType[];
    newCollaborators: CollaboratorItemType[];
    /** 兼容旧版协作者 API，用于判断继承冲突。 */
    parentCollaborators?: CollaboratorItemType[];
    tx: DbSession;
  } & WritableResourceTreePermissionSource): Promise<void> {
    assertDbSession({
      tx,
      operationName: 'updateResourceCollaborators',
      repos: mergePermissionTxRepos(
        resolvePermissionTxRepos(affectsModelResourcePermission({ resourceType })),
        resourceTreeAdapter?.txRepos
      )
    });
    const adapter = resolveWritableResourceTreeAdapter({
      resourceTreeAdapter,
      operationName: 'updateResourceCollaborators'
    });

    const normalizedTeamId = String(resource.teamId);
    const normalizedResourceId = String(resource._id);
    const normalizedOldCollaborators = oldCollaborators.map(normalizeCollaboratorItem);
    const normalizedNewCollaborators = newCollaborators.map(normalizeCollaboratorItem);
    const normalizedParentCollaborators = parentCollaborators?.map(normalizeCollaboratorItem);

    // 冲突判断放宽为「有父级」：根 collection（parentId 空）传入 dataset 父级 clbs 时同样可触发
    if (
      normalizedParentCollaborators &&
      shouldInheritResourcePermission(resource.inheritPermission) &&
      (resource.parentId || normalizedParentCollaborators.length > 0) &&
      checkRoleUpdateConflict({
        parentClbs: normalizedParentCollaborators,
        newChildClbs: normalizedNewCollaborators
      })
    ) {
      await adapter.setInheritPermission({
        teamId: normalizedTeamId,
        resourceId: normalizedResourceId,
        inheritPermission: false,
        tx
      });
    }

    await this.resourcePermissionRepo.replaceResource({
      teamId: normalizedTeamId,
      resourceType,
      resourceId: normalizedResourceId,
      collaborators: normalizedNewCollaborators,
      tx
    });
    await this.propagateResourceTreePermissions({
      resource,
      adapter,
      resourceType,
      oldParentCollaborators: normalizedOldCollaborators,
      newParentCollaborators: normalizedNewCollaborators,
      activeTx: tx
    });
    await this.invalidateModelAuthCacheIfNeeded({
      teamId: normalizedTeamId,
      resourceType,
      tx
    });
  }

  /** 移动资源时替换资源自身 ACL，并按新快照同步继承子树。 */
  async moveResourcePermissions({
    resource,
    newParentId,
    resourceTreeAdapter,
    resourceType,
    newParentCollaborators,
    oldParentCollaborators: oldParentCollaboratorsOverride,
    tx
  }: {
    resource: SyncChildrenPermissionResourceType;
    newParentId?: ParentIdType;
    resourceType: PerResourceTypeEnum;
    newParentCollaborators: CollaboratorItemType[];
    /** 旧父级快照覆盖（'从根移动'：根 collection 旧父级 = dataset，缺省时内部按 resource.parentId 读取）。 */
    oldParentCollaborators?: CollaboratorItemType[];
    tx: DbSession;
  } & ResourceTreePermissionSource): Promise<{
    newParentId?: ParentIdType;
    collaborators: CollaboratorItemType[];
  }> {
    assertDbSession({
      tx,
      operationName: 'moveResourcePermissions',
      repos: mergePermissionTxRepos(
        resolvePermissionTxRepos(affectsModelResourcePermission({ resourceType })),
        resourceTreeAdapter?.txRepos
      )
    });
    const adapter = resolveResourceTreeAdapter({
      resourceTreeAdapter,
      operationName: 'moveResourcePermissions'
    });

    const normalizedTeamId = String(resource.teamId);
    const normalizedResourceId = String(resource._id);
    const normalizedNewParentCollaborators = newParentCollaborators.map(normalizeCollaboratorItem);

    // 同一事务会话内必须串行读取
    const oldParentCollaborators =
      oldParentCollaboratorsOverride?.map(normalizeCollaboratorItem) ??
      (resource.parentId
        ? await this.resourcePermissionRepo.findByResource({
            teamId: normalizedTeamId,
            resourceType,
            resourceId: String(resource.parentId),
            tx
          })
        : []);
    const oldResourceCollaborators = await this.resourcePermissionRepo.findByResource({
      teamId: normalizedTeamId,
      resourceType,
      resourceId: normalizedResourceId,
      tx
    });
    const newResourceCollaborators = calculateInheritedResourceCollaborators({
      oldParentCollaborators,
      newParentCollaborators: normalizedNewParentCollaborators,
      childCollaborators: oldResourceCollaborators
    });

    await this.resourcePermissionRepo.replaceResource({
      teamId: normalizedTeamId,
      resourceType,
      resourceId: normalizedResourceId,
      collaborators: newResourceCollaborators,
      tx
    });

    await this.propagateResourceTreePermissions({
      resource,
      adapter,
      resourceType,
      oldParentCollaborators: oldResourceCollaborators,
      newParentCollaborators: newResourceCollaborators,
      activeTx: tx
    });
    await this.invalidateModelAuthCacheIfNeeded({
      teamId: normalizedTeamId,
      resourceType,
      tx
    });

    return { newParentId, collaborators: newResourceCollaborators };
  }

  /** 恢复继承时保留相对当前父级独有的权限位，并同步整个子树。 */
  async resumeResourcePermissionInheritance({
    resource,
    resourceTreeAdapter,
    resourceType,
    parentResourceType,
    parentResourceId,
    tx
  }: {
    resource: SyncChildrenPermissionResourceType;
    resourceType: PerResourceTypeEnum;
    /** 跨类型父级覆盖（根 collection → dataset）。缺省时父级 = resource.parentId（同类型）。 */
    parentResourceType?: PerResourceTypeEnum;
    parentResourceId?: string;
    tx?: DbSession;
  } & WritableResourceTreePermissionSource): Promise<void> {
    const touchesModel = affectsModelResourcePermission({ resourceType });
    const extraRepos = resourceTreeAdapter?.txRepos;
    assertDbSession({
      tx,
      repos: mergePermissionTxRepos(resolvePermissionTxRepos(touchesModel), extraRepos)
    });
    // 进入事务前先解析并校验来源合法性，避免配置错误仍开启空事务。
    const adapter = resolveWritableResourceTreeAdapter({
      resourceTreeAdapter,
      operationName: 'resumeResourcePermissionInheritance'
    });

    const normalizedTeamId = String(resource.teamId);
    const normalizedResourceId = String(resource._id);
    const effectiveParentId = parentResourceId ?? resource.parentId;

    await runWithValidatedPermissionTx({
      tx,
      includeModelCacheInvalidation: touchesModel,
      extraRepos,
      fn: async (activeTx) => {
        const parentCollaborators = effectiveParentId
          ? await this.resourcePermissionRepo.findByResource({
              teamId: normalizedTeamId,
              resourceType: parentResourceType ?? resourceType,
              resourceId: String(effectiveParentId),
              tx: activeTx
            })
          : [];
        const oldResourceCollaborators = await this.resourcePermissionRepo.findByResource({
          teamId: normalizedTeamId,
          resourceType,
          resourceId: normalizedResourceId,
          tx: activeTx
        });
        const newResourceCollaborators = calculateInheritedResourceCollaborators({
          oldParentCollaborators: parentCollaborators,
          newParentCollaborators: parentCollaborators,
          childCollaborators: oldResourceCollaborators
        });

        await this.resourcePermissionRepo.replaceResource({
          teamId: normalizedTeamId,
          resourceType,
          resourceId: normalizedResourceId,
          collaborators: newResourceCollaborators,
          tx: activeTx
        });
        await this.propagateResourceTreePermissions({
          resource,
          adapter,
          resourceType,
          oldParentCollaborators: oldResourceCollaborators,
          newParentCollaborators: newResourceCollaborators,
          activeTx
        });
        await adapter.setInheritPermission({
          teamId: normalizedTeamId,
          resourceId: normalizedResourceId,
          inheritPermission: true,
          tx: activeTx
        });
        await this.invalidateModelAuthCacheIfNeeded({
          teamId: normalizedTeamId,
          resourceType,
          tx: activeTx
        });
      }
    });
  }
}

export const resourcePermissionService = new ResourcePermissionService();
