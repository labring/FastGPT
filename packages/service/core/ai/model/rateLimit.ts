import { RedisInvalidArgumentError } from '@fastgpt/dal/redis';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { isTeamModel } from '@fastgpt/global/core/ai/model/utils';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';
import { getLogger, LogCategories } from '../../../common/logger';
import { consumeTeamModelRateLimit } from '../../../common/rateLimit/interface/team';
import { teamQPM } from '../../../support/wallet/sub/utils';
import { ModelRequestError } from '../error';

const logger = getLogger(LogCategories.MODULE.AI.MODEL);

const TEAM_MODEL_QPM_WINDOW_SECONDS = 60;

type TeamModelRateLimitTarget = {
  scope?: string;
  teamId?: string | null;
  model?: string;
};

/**
 * 团队模型推理出口的统一套餐准入与 QPM 限流守卫（覆盖 LLM / Embedding / Rerank / TTS / STT）。
 * - 仅对团队作用域模型且未使用用户自带 OpenAI Key 的调用生效；
 * - 未开启商业套餐（`limit === undefined`）直接放行；
 * - 权威套餐读取失败按 fail-closed 抛出可重试的 503 `serviceUnavailable`，不放行上游调用；
 * - 商业套餐已开启但 `teamModelRequestsPerMinute` 为 0 或未配置时，抛出不可重试的 403 `teamModelNotSupport`；
 * - 命中每分钟 QPM 上限时，抛出可重试的 429 `rateLimited`（携带剩余窗口 `retryAfterMs`）；
 * - 仅在确认套餐支持后的限流计数基础设施异常按 fail-open 放行，避免阻塞正常模型调用。
 */
export const assertTeamModelRuntimeLimit = async ({
  model,
  userKey
}: {
  model?: TeamModelRateLimitTarget;
  userKey?: OpenaiAccountType;
}): Promise<void> => {
  if (!model || !isTeamModel(model) || userKey?.key) return;
  const teamId = model.teamId ? String(model.teamId) : undefined;
  if (!teamId) return;

  let limit: number | undefined;
  try {
    limit = await teamQPM.getTeamModelQPMLimit(teamId);
  } catch (error) {
    // 权威套餐查询失败时无法确认团队是否具备团队模型准入资格，必须 fail-closed 阻断上游调用。
    logger.error('Team model QPM plan lookup failed, rejecting request', {
      teamId,
      model: model.model,
      error
    });
    throw new ModelRequestError(ModelErrEnum.serviceUnavailable, {
      category: 'upstreamUnavailable',
      retryable: true,
      upstreamStatus: 503,
      cause: error
    });
  }

  if (limit === undefined) return;
  if (limit <= 0) {
    throw new ModelRequestError(ModelErrEnum.teamModelNotSupport, {
      category: 'permissionDenied',
      retryable: false,
      upstreamStatus: 403
    });
  }

  let result: Awaited<ReturnType<typeof consumeTeamModelRateLimit>>;
  try {
    result = await consumeTeamModelRateLimit({
      teamId,
      limit,
      seconds: TEAM_MODEL_QPM_WINDOW_SECONDS
    });
  } catch (error) {
    if (error instanceof RedisInvalidArgumentError) throw error;

    logger.error('Team model QPM rate limit check failed, skipping rate limit (fail open)', {
      teamId,
      model: model.model,
      error
    });
    return;
  }

  if (!result.allowed) {
    logger.info('Team model QPM limit exceeded', {
      teamId,
      model: model.model,
      currentCount: result.currentCount,
      limit,
      ttlSeconds: result.ttlSeconds
    });
    throw new ModelRequestError(ModelErrEnum.rateLimited, {
      category: 'rateLimited',
      retryable: true,
      retryAfterMs: Math.max(1000, result.ttlSeconds * 1000),
      upstreamStatus: 429
    });
  }
};
