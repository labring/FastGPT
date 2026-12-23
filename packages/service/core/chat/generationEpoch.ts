import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type {
  ChatItemProjectedDTO,
  ChatItemSelectableField
} from '@fastgpt/dal/db/repos/chatItem/repo.type';
import {
  ChatRoleEnum,
  isSkipSaveChatId,
  type ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { getLogger, LogCategories } from '../../common/logger';

const logger = getLogger(LogCategories.MODULE.CHAT);

type PreparedAiRoundInspection =
  | { status: 'pending'; aiItem: ChatItemProjectedDTO }
  | { status: 'committed'; aiItem: ChatItemProjectedDTO }
  | { status: 'unknown' };

/** 点查预创建 AI 占位状态时使用的受控投影字段列表（供 `inspectPreparedAiRound` 与事务内 `onlyIfPending` 共用）。 */
export const PREPARED_AI_INSPECTION_FIELDS = [
  'dataId',
  'obj',
  'value',
  'memories',
  'customFeedbacks',
  'errorMsg',
  'durationSeconds'
] as const satisfies readonly ChatItemSelectableField[];

/**
 * 判断当前生效的 `ChatRepository` 实现是否支持多代次 CAS（`claimGenerationEpoch`）。
 * 过渡期普通 PR 仅实现 MongoDB；未适配方言在准备与执行阶段回退既有单轮逻辑并禁用无保护接管与备忘重放，
 * 已适配方言仍严格执行代次认领，不掩盖真实冲突或未知提交。
 */
export const supportsChatGenerationEpoch = (): boolean =>
  typeof injectRepo(ChatRepoToken).claimGenerationEpoch === 'function';

/**
 * 判断预创建的 AI 占位消息是否已有最终提交结果（非空内容、错误态或完成耗时任一落盘）：
 * `prepareChatRound` 仅写入 `{ obj: AI, value: [] }`，而 `finalizeChatRound` 必写 `durationSeconds`、
 * `failChatRound` 必写 `errorMsg`，据此可在无代次 CAS 时权威区分待完成占位与已提交回复。
 */
export const isPreparedAiItemCommitted = (
  item: Pick<ChatItemProjectedDTO, 'value' | 'errorMsg' | 'durationSeconds'>
): boolean =>
  (Array.isArray(item.value) && item.value.length > 0) ||
  Boolean(item.errorMsg) ||
  (typeof item.durationSeconds === 'number' && Number.isFinite(item.durationSeconds));

/**
 * 点查预创建轮次的权威 AI 消息状态（观察者防假死超时与无代次中断收尾共用）：
 * - 已落盘结果返回 `committed`；
 * - 确认仍为空占位返回 `pending`；
 * - 缺参、记录缺失或数据库查询异常返回 `unknown`（绝不推断为失败或覆写既有结果）。
 */
export const inspectPreparedAiRound = async ({
  sourceType,
  sourceId,
  chatId,
  responseChatItemId
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  responseChatItemId?: string;
}): Promise<PreparedAiRoundInspection> => {
  if (!chatId || isSkipSaveChatId(chatId) || !responseChatItemId) {
    return { status: 'unknown' };
  }

  let matched: ChatItemProjectedDTO | null;
  try {
    matched = await injectRepo(ChatItemRepoToken).findByDataId({
      sourceType,
      sourceId: String(sourceId),
      chatId,
      dataId: responseChatItemId,
      obj: ChatRoleEnum.AI,
      fields: PREPARED_AI_INSPECTION_FIELDS
    });
  } catch (error) {
    logger.warn('Failed to query authoritative AI item state', {
      sourceType,
      sourceId,
      chatId,
      responseChatItemId,
      error
    });
    return { status: 'unknown' };
  }

  if (!matched) {
    return { status: 'unknown' };
  }

  return isPreparedAiItemCommitted(matched)
    ? { status: 'committed', aiItem: matched }
    : { status: 'pending', aiItem: matched };
};
