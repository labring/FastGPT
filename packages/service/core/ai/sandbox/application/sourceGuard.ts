/** Sandbox source 存活校验，作为 provisioning 与删除之间的持久 fence。 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { isAppSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

// Next.js/Turbopack 按需拆包可能多次加载模块，使用进程内共享 Symbol 保持错误身份。
const sandboxSourceMissingErrorBrand = Symbol.for('fastgpt.SandboxSourceMissingError');

/** 业务 source 不存在或已软删除；调用方可据此决定是否显式跳过遗留资源。 */
export class SandboxSourceMissingError extends Error {
  readonly [sandboxSourceMissingErrorBrand] = true;

  constructor(params: { sourceType: ChatSourceTypeEnum; sourceId: string }) {
    super(`Sandbox source is missing or deleted: ${params.sourceType}/${params.sourceId}`);
    this.name = 'SandboxSourceMissingError';
  }
}

/** 跨 chunk 识别业务 source 不存在或已软删除错误；非 Error 对象及其他运行期异常返回 false。 */
export const isSandboxSourceMissingError = (error: unknown): error is SandboxSourceMissingError =>
  error instanceof SandboxSourceMissingError ||
  (error instanceof Error &&
    sandboxSourceMissingErrorBrand in error &&
    error[sandboxSourceMissingErrorBrand] === true);

/** source 不存在或已经设置 deleteTime 时禁止创建、恢复或迁移 Sandbox。 */
export async function assertSandboxSourceActive(params: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
}) {
  await resolveSandboxSourceTeamId(params);
}

/**
 * 校验 source 存活并解析其团队归属：一次投影查询同时完成持久 fence 与 teamId 解析。
 *
 * source 缺失或软删除时抛 SandboxSourceMissingError；source 存在但缺少 teamId 时返回
 * undefined，仅存活校验允许该结果。运行入口由 ensureSandboxTeamOwnership 拒绝无团队资源。
 */
export async function resolveSandboxSourceTeamId(params: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
}): Promise<string | undefined> {
  const doc = await (async () => {
    if (isAppSandboxSourceType(params.sourceType)) {
      return injectRepo(AppRepoToken).findActiveTeamScopeById({ id: params.sourceId });
    }
    if (params.sourceType === ChatSourceTypeEnum.skillEdit) {
      return injectRepo(AgentSkillRepoToken).findActiveTeamScopeById({ id: params.sourceId });
    }
    return null;
  })();

  if (!doc) {
    throw new SandboxSourceMissingError(params);
  }
  return doc.teamId ? String(doc.teamId) : undefined;
}

/** Source 删除任务只能清理已经由主业务事务标记为删除的资源。 */
export async function assertSandboxSourceDeleted(params: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
}) {
  const deleted = await (async () => {
    if (isAppSandboxSourceType(params.sourceType)) {
      return injectRepo(AppRepoToken).existsDeletedById({ id: params.sourceId });
    }
    if (params.sourceType === ChatSourceTypeEnum.skillEdit) {
      const deletedIds = await injectRepo(AgentSkillRepoToken).findDeletedIdsByIds({
        ids: [params.sourceId]
      });
      return deletedIds.length > 0;
    }
    return false;
  })();

  if (!deleted) {
    throw new Error(
      `Sandbox source is not marked for deletion: ${params.sourceType}/${params.sourceId}`
    );
  }
}

/** 批量查询已标记软删除的 Skill ID 集合，避免删除编排 N+1 查询。 */
export async function findDeletedSkillIds(skillIds: string[]): Promise<Set<string>> {
  if (skillIds.length === 0) return new Set();
  const ids = await injectRepo(AgentSkillRepoToken).findDeletedIdsByIds({ ids: skillIds });
  return new Set(ids);
}
