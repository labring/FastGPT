import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { defineRateLimitInterface } from '../core';
import { RateLimitSceneEnum } from '../type';

type TeamRateLimitParams = {
  teamId: string;
  limit: number;
  seconds: number;
};

const teamChatRateLimit = defineRateLimitInterface<TeamRateLimitParams>({
  scene: RateLimitSceneEnum.Team,
  policy: 'chat-qpm',
  failureMode: 'open',
  getKeySegments: ({ teamId }) => ['team', teamId],
  getLimit: ({ limit }) => limit,
  getWindowSeconds: ({ seconds }) => seconds,
  createError: () => ERROR_ENUM.tooManyRequest
});

const teamModelRateLimit = defineRateLimitInterface<TeamRateLimitParams>({
  scene: RateLimitSceneEnum.Team,
  policy: 'model-qpm',
  failureMode: 'open',
  getKeySegments: ({ teamId }) => ['team', normalizeEntityId(String(teamId))],
  getLimit: ({ limit }) => limit,
  getWindowSeconds: ({ seconds }) => seconds,
  createError: () => ERROR_ENUM.tooManyRequest
});

/** 返回团队聊天 QPM 的原始计数结果，供统一 API 包装层保留现有错误映射。 */
export const consumeTeamChatRateLimit = teamChatRateLimit.consume;

/** 返回团队模型 QPM 的原始计数结果，供模型运行时出口统一映射限流错误与剩余窗口。 */
export const consumeTeamModelRateLimit = teamModelRateLimit.consume;
