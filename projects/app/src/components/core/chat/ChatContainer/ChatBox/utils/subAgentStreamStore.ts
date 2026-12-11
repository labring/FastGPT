import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { SubAgentStreamMessage } from '../../type';
import { applyChatStreamEvent } from './streamValues';

const EMPTY_VALUES: AIChatItemValueItemType[] = [];

/**
 * 判断终态工具结果是否应撤回实时子 Agent 轨迹：
 * - 携带 `subAgentRef` 说明已终态落盘，交由 `SubAgentTracePanel` 无闪烁切换持久化轨迹；
 * - `response` 为 `undefined`（仍在运行）或 `'none'`（交互挂起占位）时保留实时轨迹供填写表单期间查看；
 * - 其余无 `subAgentRef` 的终态结果（内容审核拦截、未过审停止、并发冲突或未持久化子流程）立即撤回。
 */
export const isTerminalToolWithoutSubAgentRef = (tool?: {
  id?: string;
  response?: string | null;
  subAgentRef?: unknown;
}): tool is { id: string; response: string; subAgentRef?: undefined } =>
  Boolean(
    tool?.id && !tool.subAgentRef && typeof tool.response === 'string' && tool.response !== 'none'
  );

/**
 * 纯 TS 外部 store，管理单会话内子 Agent 的实时流式步骤：
 * 按 `toolCallPath.join('/')` 分片订阅，仅唤醒已展开且收到新 token 的卡片。
 */
export const createSubAgentStreamStore = () => {
  const liveByPath = new Map<string, AIChatItemValueItemType[]>();
  const listeners = new Map<string, Set<() => void>>();

  const notify = (pathKeys: Iterable<string>) => {
    for (const pathKey of pathKeys) {
      listeners.get(pathKey)?.forEach((listener) => listener());
    }
  };

  /** 删除指定路径及其全部后代路径（严格按 `/` 分隔边界匹配，避免误删同前缀兄弟 ID）。 */
  const deletePathSubtree = (pathPrefix: readonly string[], changed: Set<string>) => {
    if (liveByPath.size === 0 || pathPrefix.length === 0) return;
    const prefixKey = pathPrefix.join('/');
    if (!prefixKey) return;

    const childPrefix = `${prefixKey}/`;
    for (const key of Array.from(liveByPath.keys())) {
      if (key === prefixKey || key.startsWith(childPrefix)) {
        liveByPath.delete(key);
        changed.add(key);
      }
    }
  };

  return {
    subscribe(pathKey: string, listener: () => void) {
      let set = listeners.get(pathKey);
      if (!set) {
        set = new Set();
        listeners.set(pathKey, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(pathKey);
      };
    },

    getSnapshot(pathKey: string): AIChatItemValueItemType[] {
      return liveByPath.get(pathKey) ?? EMPTY_VALUES;
    },

    applyEvents(events: readonly SubAgentStreamMessage[]) {
      if (events.length === 0) return;
      const changed = new Set<string>();
      for (const { toolCallPath, message } of events) {
        if (!toolCallPath.length) continue;
        const pathKey = toolCallPath.join('/');
        const current = liveByPath.get(pathKey) ?? EMPTY_VALUES;
        const next = applyChatStreamEvent(current, message);
        if (next !== current) {
          liveByPath.set(pathKey, next);
          changed.add(pathKey);
        }

        // 嵌套子 Agent 收到无 subAgentRef 的终态 toolResponse 时，同步撤回其对应子路径与所有后代实时轨迹。
        if (
          message.event === SseResponseEventEnum.toolResponse &&
          isTerminalToolWithoutSubAgentRef(message.tool)
        ) {
          deletePathSubtree([...toolCallPath, message.tool.id], changed);
        }
      }
      if (changed.size > 0) notify(changed);
    },

    /** 清理指定工具路径及其全部嵌套后代路径，并通知受影响订阅方回退至终态工具详情。 */
    clearPath(pathPrefix: readonly string[]) {
      const cleared = new Set<string>();
      deletePathSubtree(pathPrefix, cleared);
      if (cleared.size > 0) notify(cleared);
    },

    reset() {
      if (liveByPath.size === 0) return;
      const clearedPaths = Array.from(liveByPath.keys());
      liveByPath.clear();
      notify(clearedPaths);
    }
  };
};

export type SubAgentStreamStore = ReturnType<typeof createSubAgentStreamStore>;
