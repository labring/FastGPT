import {
  workflowDebugVariablesCache,
  type WorkflowDebugPasswordVariables,
  type WorkflowDebugVariablesCache
} from '@fastgpt/dal/redis/workflow/debugVariables';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { SecretMaskedValue } from '@fastgpt/global/common/secret/constants';
import {
  isMaskedSecretValue,
  normalizeDeclaredPasswordValue,
  parseSecretValue
} from '@fastgpt/global/common/secret/utils';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { getLogger, LogCategories } from '../../../common/logger';
import { encryptSecret } from '../../../common/secret/aes256gcm';
import { UNRESOLVED_MASKED_SECRET_ERROR } from '../../../common/secret/utils';
import { mergeChatRequestVariables } from '../../chat/utils';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);
const WORKFLOW_DEBUG_SECRET_PERSIST_ERROR = i18nT('app:workflow_debug_secret_persist_failed');

type PasswordPluginInput = Pick<FlowNodeInputItemType, 'key' | 'renderTypeList' | 'defaultValue'>;

const collectPasswordVariableKeys = ({
  variableConfig,
  pluginInputs
}: {
  variableConfig?: VariableItemType[];
  pluginInputs?: Pick<FlowNodeInputItemType, 'key' | 'renderTypeList'>[];
}): { canonicalKeys: Set<string>; incomingKeys: Set<string> } => {
  const canonicalKeys = new Set<string>();
  const incomingKeys = new Set<string>();

  for (const item of variableConfig ?? []) {
    if (item.type !== VariableInputEnum.password) continue;
    canonicalKeys.add(item.key);
    incomingKeys.add(item.key);
    if (item.label) {
      incomingKeys.add(item.label);
    }
  }

  for (const input of pluginInputs ?? []) {
    if (!input.renderTypeList?.includes(FlowNodeInputTypeEnum.password)) continue;
    canonicalKeys.add(input.key);
    incomingKeys.add(input.key);
  }

  return { canonicalKeys, incomingKeys };
};

/**
 * 解析单步调试请求的密码变量：
 * - 续跑（携带 `sessionId`）且包含密码占位符时，仅从服务端按 `(tmbId, appId, sessionId)` 缓存的上一阶段状态恢复；
 *   缓存缺失或读取失败时抛出 `UNRESOLVED_MASKED_SECRET_ERROR`，绝不静默回退默认值或空串。
 * - 首步初始化（无 `sessionId`）时允许回退至草稿/配置默认值；显式清空（如 `{ value: '' }`）始终保留。
 */
export const resolveWorkflowDebugRequestVariables = async ({
  tmbId,
  appId,
  sessionId,
  incomingVariables,
  variableConfig,
  pluginInputs,
  cache = workflowDebugVariablesCache
}: {
  tmbId: string;
  appId: string;
  sessionId?: string;
  incomingVariables?: Record<string, unknown>;
  variableConfig?: VariableItemType[];
  pluginInputs?: PasswordPluginInput[];
  cache?: Pick<WorkflowDebugVariablesCache, 'get'>;
}): Promise<Record<string, any>> => {
  const isContinuation = Boolean(sessionId);
  const { incomingKeys } = collectPasswordVariableKeys({ variableConfig, pluginInputs });
  const hasMaskedPasswordVariable = Boolean(
    incomingVariables &&
    Array.from(incomingKeys).some(
      (key) => Object.hasOwn(incomingVariables, key) && isMaskedSecretValue(incomingVariables[key])
    )
  );

  if (sessionId && hasMaskedPasswordVariable) {
    let sessionVariables: WorkflowDebugPasswordVariables | null;
    try {
      sessionVariables = await cache.get({ tmbId, appId, sessionId });
    } catch (error) {
      logger.warn('Failed to load workflow debug password variables from Redis', {
        tmbId,
        appId,
        sessionId,
        error
      });
      throw new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR);
    }
    if (!sessionVariables) {
      throw new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR);
    }
    return mergeChatRequestVariables({
      storedVariables: sessionVariables,
      incomingVariables,
      variableConfig,
      pluginInputs,
      fallbackToDefault: false,
      onUnresolvedMask: 'throw'
    });
  }

  return mergeChatRequestVariables({
    storedVariables: undefined,
    incomingVariables,
    variableConfig,
    pluginInputs,
    fallbackToDefault: !isContinuation,
    onUnresolvedMask: 'throw'
  });
};

/**
 * 持久化单步调试本步结束后的密码变量密文（按 `(tmbId, appId, sessionId)` 隔离），
 * 供「下一步」收到脱敏占位符时恢复。显式清空的密文（`encryptSecret('')`）会被保留，避免下一步退回默认值。
 * 写入或清理失败时中止本步响应并尽力失效旧快照，避免下一步静默读回上一步的值。
 */
export const persistWorkflowDebugPasswordVariables = async ({
  tmbId,
  appId,
  sessionId,
  newVariables,
  variableConfig,
  pluginInputs,
  isContinuation,
  cache = workflowDebugVariablesCache
}: {
  tmbId: string;
  appId: string;
  sessionId: string;
  newVariables?: Record<string, unknown>;
  variableConfig?: VariableItemType[];
  pluginInputs?: Pick<FlowNodeInputItemType, 'key' | 'renderTypeList'>[];
  isContinuation: boolean;
  cache?: Pick<WorkflowDebugVariablesCache, 'save' | 'delete'>;
}): Promise<void> => {
  const { canonicalKeys } = collectPasswordVariableKeys({ variableConfig, pluginInputs });
  if (canonicalKeys.size === 0) return;

  const entries: WorkflowDebugPasswordVariables = {};
  for (const key of canonicalKeys) {
    if (!newVariables || !Object.hasOwn(newVariables, key)) continue;
    const raw = newVariables[key];
    if (raw === undefined || raw === null) continue;
    const parsed = parseSecretValue(normalizeDeclaredPasswordValue(raw));
    if (parsed && 'secret' in parsed && parsed.secret && parsed.secret !== SecretMaskedValue) {
      entries[key] = { secret: parsed.secret };
    } else if (parsed && 'value' in parsed) {
      entries[key] = { secret: encryptSecret(parsed.value) };
    }
  }

  if (Object.keys(entries).length > 0) {
    try {
      await cache.save({ tmbId, appId, sessionId, variables: entries });
    } catch (error) {
      logger.error('Failed to persist workflow debug password variables to Redis', {
        tmbId,
        appId,
        sessionId,
        error
      });
      // 写入结果未确认时尽力清理同会话旧快照，避免后续请求沿用上一步密文；清理失败不覆写主异常。
      if (isContinuation) {
        try {
          await cache.delete({ tmbId, appId, sessionId });
        } catch (deleteError) {
          logger.warn(
            'Failed to invalidate stale workflow debug password variables after save error',
            {
              tmbId,
              appId,
              sessionId,
              error: deleteError
            }
          );
        }
      }
      throw new Error(WORKFLOW_DEBUG_SECRET_PERSIST_ERROR, { cause: error });
    }
  } else if (isContinuation) {
    try {
      await cache.delete({ tmbId, appId, sessionId });
    } catch (error) {
      logger.error('Failed to delete workflow debug password variables from Redis', {
        tmbId,
        appId,
        sessionId,
        error
      });
      throw new Error(WORKFLOW_DEBUG_SECRET_PERSIST_ERROR, { cause: error });
    }
  }
};
