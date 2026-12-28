import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppTypeRead } from '@fastgpt/global/core/app/type';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ZodError } from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  isDbTransactionOutcomeUnknownError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { TeamAuditRepoToken } from '@fastgpt/dal/db/repos/teamAudit/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getLogger, LogCategories } from '../../../common/logger';
import type {
  AdminAuditEventEnum,
  AuditEventEnum,
  AdminAuditEventParamsType,
  AuditEventParamsType,
  DatasetAuditEvent,
  DatasetAuditEventParamsType,
  TeamAuditEvent
} from '@fastgpt/global/support/user/audit/constants';
import type { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { delay } from '@fastgpt/global/common/system/utils';
import type { AuditResourceType } from '@fastgpt/global/support/user/audit/type';

const logger = getLogger(LogCategories.INFRA.MONGO);

export type AuditLogInput = {
  tmbId: string;
  teamId: string;
  event: TeamAuditEvent | AdminAuditEventEnum;
  resources?: AuditResourceType[];
  params?: Record<string, unknown>;
};

type AddAuditLogInput<T, P> = {
  teamId: string;
  event: T;
  resources?: AuditResourceType[];
  params?: P;
} & (
  | {
      tmbId: string;
      scope?: 'member';
    }
  | {
      tmbId?: never;
      scope: 'system';
    }
);

export function getI18nAppType(type: AppTypeRead): string {
  if (type === AppTypeEnum.folder) return i18nT('account_team:type.Folder');
  if (type === AppTypeEnum.simple) return i18nT('app:type.Chat_Agent');
  if (type === AppTypeEnum.chatAgent) return 'Agent';
  if (type === AppTypeEnum.workflow) return i18nT('account_team:type.Workflow bot');
  if (type === AppTypeEnum.workflowTool) return i18nT('app:toolType_workflow');
  if (type === AppTypeEnum.httpPlugin) return i18nT('account_team:type.Http plugin');
  if (type === AppTypeEnum.httpToolSet) return i18nT('app:toolType_http');
  if (type === AppTypeEnum.mcpToolSet) return i18nT('app:toolType_mcp');
  if (type === AppTypeEnum.tool) return i18nT('app:toolType_mcp');
  return i18nT('common:UnKnow');
}

export function getI18nCollaboratorItemType({
  tmbId,
  groupId,
  orgId
}: {
  tmbId?: string;
  groupId?: string;
  orgId?: string;
}): string {
  if (tmbId) return i18nT('account_team:member');
  if (groupId) return i18nT('account_team:group');
  if (orgId) return i18nT('account_team:department');
  return i18nT('common:UnKnow');
}

export function getI18nDatasetType(type: DatasetTypeEnum | string): string {
  if (type === DatasetTypeEnum.folder) return i18nT('account_team:dataset.folder_dataset');
  if (type === DatasetTypeEnum.dataset) return i18nT('account_team:dataset.common_dataset');
  if (type === DatasetTypeEnum.websiteDataset) return i18nT('account_team:dataset.website_dataset');
  if (type === DatasetTypeEnum.externalFile) return i18nT('account_team:dataset.external_file');
  if (type === DatasetTypeEnum.apiDataset) return i18nT('account_team:dataset.api_file');
  if (type === DatasetTypeEnum.feishu) return i18nT('account_team:dataset.feishu_dataset');
  if (type === DatasetTypeEnum.yuque) return i18nT('account_team:dataset.yuque_dataset');
  if (type === DatasetTypeEnum.dingtalk) return i18nT('account_team:dataset.dingtalk_dataset');
  if (type === DatasetTypeEnum.externalDataset) return i18nT('dataset:external_dataset');
  return i18nT('common:UnKnow');
}

export function getI18nSkillType(type: AgentSkillTypeEnum | string): string {
  if (type === AgentSkillTypeEnum.folder) return i18nT('account_team:skill.folder');
  if (type === AgentSkillTypeEnum.skill) return i18nT('account_team:skill.skill');
  return i18nT('common:UnKnow');
}

export function getI18nInformLevel(level: string): string {
  if (level === 'common') return i18nT('account_team:inform_level_common');
  if (level === 'important') return i18nT('account_team:inform_level_important');
  if (level === 'emergency') return i18nT('account_team:inform_level_emergency');
  return i18nT('common:UnKnow');
}

/** 解析管理员持久化操作者成员 ID：按团队真实所有者（ownerId）查出自有团队成员锚点，避免切换至客户团队后随客户团队删除而失效。 */
export const resolvePersistentAdminAuditTmbId = async ({
  userId,
  fallbackTmbId
}: {
  userId: string;
  fallbackTmbId: string;
}): Promise<string> => {
  const ownedTeamId = await injectRepo(TeamRepoToken)
    .findOldestActiveIdByOwner({
      ownerId: userId,
      sortBy: '_id',
      useReadReplica: true
    })
    .catch(() => null);
  if (ownedTeamId) {
    const ownMemberId = await injectRepo(TeamMemberRepoToken)
      .findIdByTeamAndUser({
        teamId: ownedTeamId,
        userId: String(userId),
        useReadReplica: true
      })
      .catch(() => null);
    if (ownMemberId) return ownMemberId;
  }
  return String(fallbackTmbId);
};

const AUDIT_MAX_ATTEMPTS = 4;
const AUDIT_RETRY_DELAY_MS = 500;
/** 日志库单轮批量审计事务超时上限，避免与驱动瞬态重试叠加后阻塞调用链路过久。 */
const BATCH_AUDIT_TX_TIMEOUT_MS = 10_000;

const isNonRetryableAuditError = (error: unknown): boolean =>
  error instanceof ZodError ||
  error instanceof DbConfigurationError ||
  isDbUniqueConflictError(error) ||
  error instanceof DbRecordCorruptedError ||
  isDbTransactionOutcomeUnknownError(error);

/** 写入审计及可选资源关联，内部重试并记录最终失败；member 作用域必须提供 tmbId。 */
export function addAuditLog<T extends AuditEventEnum>(
  input: AddAuditLogInput<T, AuditEventParamsType[T]>
): Promise<void>;

export function addAuditLog<T extends AdminAuditEventEnum>(
  input: AddAuditLogInput<T, AdminAuditEventParamsType[T]>
): Promise<void>;

/** 知识库事件：事件名取 DatasetAuditEventEnum 的点分 value，参数类型按 DatasetAuditEventParamsType 校验。 */
export function addAuditLog<T extends DatasetAuditEventEnum>(
  input: AddAuditLogInput<T, DatasetAuditEventParamsType[T]>
): Promise<void>;

export async function addAuditLog<
  T extends AuditEventEnum | AdminAuditEventEnum | DatasetAuditEvent
>(input: AddAuditLogInput<T, any>): Promise<void> {
  const { teamId, tmbId, scope, event, resources, params } = input;
  const data =
    input.scope === 'system'
      ? {
          teamId,
          scope: 'system' as const,
          event,
          ...(resources ? { resources } : {}),
          metadata: params
        }
      : {
          teamId,
          tmbId: input.tmbId,
          ...(input.scope ? { scope: input.scope } : {}),
          event,
          ...(resources ? { resources } : {}),
          metadata: params
        };

  for (let attempt = 0; attempt < AUDIT_MAX_ATTEMPTS; attempt += 1) {
    try {
      await injectRepo(TeamAuditRepoToken).create({ data });
      return;
    } catch (error) {
      if (isNonRetryableAuditError(error) || attempt + 1 >= AUDIT_MAX_ATTEMPTS) {
        logger.error('Audit log write failed', { error, teamId, tmbId, scope, event });
        return;
      }
      await delay(AUDIT_RETRY_DELAY_MS);
    }
  }
}

/**
 * 批量写入审计日志（best-effort 后置审计门面，永不向外抛异常以防将已提交的主业务误报为失败）：
 * 经日志库事务对齐提交与重试边界，避免多分片写入中途失败重试导致前序分片重复落库；
 * 命中 `DbTransactionOutcomeUnknownError` 时严禁重试，单独记录高优结构化错误日志后直接返回。
 */
export const addAuditLogs = async (logs: AuditLogInput[]): Promise<void> => {
  if (logs.length === 0) return;

  const items = logs.map(({ tmbId, teamId, event, resources, params }) => ({
    tmbId,
    teamId,
    event,
    ...(resources ? { resources } : {}),
    metadata: params
  }));

  for (let attempt = 0; attempt < AUDIT_MAX_ATTEMPTS; attempt += 1) {
    try {
      await runInTransaction(
        async (tx) => {
          await injectRepo(TeamAuditRepoToken).insertMany({ items, tx });
        },
        {
          repos: [TeamAuditRepoToken],
          datasource: 'log',
          timeoutMs: BATCH_AUDIT_TX_TIMEOUT_MS
        }
      );
      return;
    } catch (error) {
      // 提交结果未知时严禁重试，单独记录高优错误日志并结束，避免反向污染已提交的主业务结果。
      if (isDbTransactionOutcomeUnknownError(error)) {
        logger.error('Batch audit log write outcome is unknown', { error, count: logs.length });
        return;
      }
      // 校验/配置/唯一冲突/脏数据错误不可通过盲目重试恢复，立即记录并退出避免空等 1.5s。
      if (isNonRetryableAuditError(error) || attempt + 1 >= AUDIT_MAX_ATTEMPTS) {
        logger.error('Batch audit log write failed', { error, count: logs.length });
        return;
      }
      await delay(AUDIT_RETRY_DELAY_MS);
    }
  }
};
