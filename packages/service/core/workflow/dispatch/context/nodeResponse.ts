import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { isToolExecutionResponse } from '@fastgpt/global/core/chat/utils';
import {
  filterNodeResponseTreeData,
  filterOutLinkPluginNodeResponseData,
  stripInternalQuoteFieldsFromNodeResponses
} from '../../../chat/responseProjection';
import {
  childrenResponseFields,
  getNodeResponseIdentityKey,
  normalizeNodeResponseChildren
} from '@fastgpt/global/core/chat/utils/mergeNode';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  createWorkflowNodeResponseWriter,
  type WorkflowNodeResponseWriter
} from '../../../chat/nodeResponseStorage';
import { isSkipSaveChatId, type ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { WorkflowNodeResponseWriteConfig } from '../utils/entry';
import type { WorkflowRuntimeSummaryType } from '../type';
import { createWorkflowRuntimeSummary, updateWorkflowRuntimeSummary } from '../utils/summary';
import { WorkflowContext } from './index';

export type WorkflowNodeResponseInput = {
  response: ChatHistoryItemResType;
  /** 只给缺少 parentId 的响应补父级，保留响应内部已有的更细层级。 */
  parentId?: string;
  /** 当前响应是否写入请求级 writer。 */
  record?: boolean;
  /** 是否实时发布；仅在调用方明确隐藏该响应时设为 false。 */
  emit?: boolean;
};

export type WorkflowNodeResponseActivity = {
  /** 当前节点执行期间是否已在当前层发布过可见（record 或 emit）的非工具错误响应。 */
  hasPublishedErrorResponse: boolean;
};

export type WorkflowNodeResponseScopeOptions = {
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
  defaultParentId?: string;
  record?: boolean;
  emit?: boolean;
  activity?: WorkflowNodeResponseActivity;
  /** 当前层响应记入 summary 时的只读回调；派生独立子流程 summary 时自动断开，避免与子流程返回摘要重复统计。 */
  onPublished?: (responses: ChatHistoryItemResType[]) => void;
  /** 单节点超时脱钩后的写入闸门，派生子作用域自动继承（OR 叠加）。 */
  isBlocked?: () => boolean;
};

/**
 * 删除已经作为独立响应发布过的内嵌 child，避免前端把同一节点当成增量再次累加。
 *
 * 父响应可能同时保留旧版 childrenResponses，而 child workflow 已经通过共享 sink 发布了
 * flat row；此时 flat row 是唯一实时来源，父响应只保留尚未独立发布的内嵌节点。
 */
const removePublishedChildren = (
  response: ChatHistoryItemResType,
  publishedResponseKeys: Set<string>
): ChatHistoryItemResType =>
  childrenResponseFields.reduce<ChatHistoryItemResType>((current, field) => {
    const children = current[field] as ChatHistoryItemResType[] | undefined;
    if (!children?.length) return current;

    const nextChildren = children
      .filter((child) => !child.id || !publishedResponseKeys.has(getNodeResponseIdentityKey(child)))
      .map((child) => removePublishedChildren(child, publishedResponseKeys));

    const nextResponse = { ...current };
    if (nextChildren.length > 0) {
      nextResponse[field] = nextChildren;
    } else {
      delete nextResponse[field];
    }
    return nextResponse;
  }, response);

/** 请求级输出 Adapter；只在入口构建时注入，不直接放进节点的运行 Context。 */
type WorkflowNodeResponseWriterLike = Pick<
  WorkflowNodeResponseWriter,
  'record' | 'close' | 'getFlatNodeResponses' | 'flush' | 'getFailedFlushCount'
>;

export type WorkflowNodeResponseOutputLike = {
  publish: (inputs: WorkflowNodeResponseInput[]) => Promise<ChatHistoryItemResType[]>;
  /** 仅向 V2 SSE 流重放已落盘节点详情卡片（不写库、不重复累加 `workflowRuntimeSummary`）。 */
  emitOnly?: (responses: ChatHistoryItemResType[]) => void;
  flush?: () => Promise<void> | void;
  getFailedFlushCount?: () => number;
  hasOutput?: boolean;
  close?: () => Promise<void> | void;
  isClosed?: () => boolean;
  getFlatNodeResponses?: () => ChatHistoryItemResType[];
};

/** 当前流程的完整响应能力；无输出时也保留独立 summary 和派生能力。 */
export type WorkflowNodeResponseContext = {
  publish: WorkflowNodeResponseOutputLike['publish'];
  emitOnly: (responses: ChatHistoryItemResType[]) => void;
  flush: () => Promise<void>;
  getFailedFlushCount: () => number;
  readonly hasOutput: boolean;
  readonly workflowRuntimeSummary: WorkflowRuntimeSummaryType;
  getChildContext: (overrides?: WorkflowNodeResponseScopeOptions) => WorkflowNodeResponseContext;
};

/** 为一次节点 callback 创建响应活动追踪，仅在当前层共享，不跨越子流程 summary 边界。 */
export const createWorkflowNodeResponseActivity = (): WorkflowNodeResponseActivity => ({
  hasPublishedErrorResponse: false
});

/**
 * 唯一的响应 Context 入口工厂。业务入口传入写入配置，测试/受控调用可注入 writer 或 output；
 * 没有输出目标时创建 summary-only Context。只有入口拥有关闭 writer 和读取 flat rows 的能力。
 */
export const createWorkflowEntryNodeResponseSink = (
  props: WorkflowNodeResponseScopeOptions & {
    apiVersion?: 'v1' | 'v2';
    responseAllData?: boolean;
    responseDetail?: boolean;
    showFullText?: boolean;
    canDownloadSource?: boolean;
    isPublicShare?: boolean;
    isOutLink?: boolean;
    isPlugin?: boolean;
  } & (
      | { writer: WorkflowNodeResponseWriterLike }
      | { output: WorkflowNodeResponseOutputLike }
      | {
          teamId: string;
          sourceType: ChatSourceTypeEnum;
          sourceId: string;
          chatId: string;
          chatItemDataId: string;
          nodeResponseWriteConfig: WorkflowNodeResponseWriteConfig;
          /** 阶段二节点持久化归属运行 ID 与代次，供读路径按 `(runId, runEpoch)` 替换跨代重跑详情。 */
          runId?: string;
          runEpoch?: number;
        }
      | { writer?: undefined; output?: undefined }
    ) = {}
): WorkflowNodeResponseContext & {
  close: () => Promise<void>;
  getFlatNodeResponses: () => ChatHistoryItemResType[];
} => {
  const output = (() => {
    if ('output' in props && props.output) return props.output;
    const writer = (() => {
      if ('writer' in props && props.writer) return props.writer;
      if ('nodeResponseWriteConfig' in props) {
        const persistToDb = props.nodeResponseWriteConfig.persistToDb;
        return createWorkflowNodeResponseWriter({
          teamId: props.teamId,
          sourceType: props.sourceType,
          sourceId: props.sourceId,
          chatId: props.chatId,
          chatItemDataId: props.chatItemDataId,
          persistToDb,
          retainInMemory: props.nodeResponseWriteConfig.retainInMemory,
          guardParentChat:
            props.nodeResponseWriteConfig.guardParentChat ??
            (Boolean(props.chatId) && persistToDb && !isSkipSaveChatId(props.chatId)),
          runId: props.runId,
          runEpoch: props.runEpoch
        });
      }
    })();
    return writer ? new WorkflowNodeResponseOutput({ ...props, writer }) : undefined;
  })();
  const context = new WorkflowNodeResponseScope({
    ...props,
    output,
    workflowRuntimeSummary: props.workflowRuntimeSummary ?? createWorkflowRuntimeSummary()
  });
  return Object.assign(context, {
    close: async () => {
      await output?.close?.();
    },
    getFlatNodeResponses: () => output?.getFlatNodeResponses?.() ?? []
  });
};

/** 当前 workflow 层的 summary 与 response 上下文；底层 output 在请求内共享。 */
class WorkflowNodeResponseScope implements WorkflowNodeResponseContext {
  private readonly output?: WorkflowNodeResponseOutputLike;
  readonly workflowRuntimeSummary: WorkflowRuntimeSummaryType;
  private readonly defaultParentId?: string;
  private readonly record: boolean;
  private readonly emit: boolean;
  private readonly activity?: WorkflowNodeResponseActivity;
  private readonly onPublished?: (responses: ChatHistoryItemResType[]) => void;
  private readonly isBlocked?: () => boolean;
  readonly hasOutput: boolean;

  constructor({
    output,
    workflowRuntimeSummary,
    defaultParentId,
    record = true,
    emit = true,
    activity,
    onPublished,
    isBlocked
  }: {
    output?: WorkflowNodeResponseOutputLike;
    workflowRuntimeSummary: WorkflowRuntimeSummaryType;
    defaultParentId?: string;
    record?: boolean;
    emit?: boolean;
    activity?: WorkflowNodeResponseActivity;
    onPublished?: (responses: ChatHistoryItemResType[]) => void;
    isBlocked?: () => boolean;
  }) {
    this.output = output;
    this.workflowRuntimeSummary = workflowRuntimeSummary;
    this.defaultParentId = defaultParentId;
    this.record = record;
    this.emit = emit;
    this.activity = activity;
    this.onPublished = onPublished;
    this.isBlocked = isBlocked;
    this.hasOutput = !!output && (output.hasOutput ?? true) && (record || emit);
  }

  async flush(): Promise<void> {
    if (this.output?.isClosed?.()) return;
    await this.output?.flush?.();
  }

  getFailedFlushCount(): number {
    return this.output?.getFailedFlushCount?.() ?? 0;
  }

  emitOnly(responses: ChatHistoryItemResType[]): void {
    if (!this.emit || responses.length === 0 || this.output?.isClosed?.() || this.isBlocked?.()) {
      return;
    }
    this.output?.emitOnly?.(responses);
  }

  async publish(inputs: WorkflowNodeResponseInput[]): Promise<ChatHistoryItemResType[]> {
    if (inputs.length === 0 || this.output?.isClosed?.() || this.isBlocked?.()) return [];

    const normalizedInputs = inputs.map(({ response, parentId, record, emit }) => {
      const normalizedParentId = response.parentId ?? parentId ?? this.defaultParentId;

      return {
        response: {
          ...response,
          ...(normalizedParentId !== undefined ? { parentId: normalizedParentId } : {})
        },
        record: this.record && record !== false,
        emit: this.emit && emit !== false
      };
    });
    const responses = normalizedInputs.map((item) => item.response);
    // 仅统计当前层、非工具且可见（record 或 emit）的错误响应，避免隐藏响应或工具错误误抑制外层兜底。
    const hasVisibleOwnError = normalizedInputs.some(
      (item) =>
        (item.record || item.emit) &&
        item.response.parentId === this.defaultParentId &&
        !isToolExecutionResponse(item.response) &&
        (item.response.error !== undefined || item.response.errorText !== undefined)
    );
    const outputResponseCount = normalizedInputs.filter((item) => item.record || item.emit).length;

    const recordPublished = () => {
      updateWorkflowRuntimeSummary({
        summary: this.workflowRuntimeSummary,
        nodeResponses: responses
      });
      this.onPublished?.(responses);
      if (this.activity && hasVisibleOwnError) {
        this.activity.hasPublishedErrorResponse = true;
      }
    };

    if (!this.output || outputResponseCount === 0) {
      recordPublished();
      return responses;
    }

    try {
      const outputResponses = await this.output.publish(normalizedInputs);
      recordPublished();
      return outputResponses;
    } catch (error) {
      // 仅对内置 WorkflowNodeResponseOutput 的提交结果未知错误记账并置位：
      // output 已补发 V2 实时可见响应，writer 已保留内存行且禁止重放或补发重复兜底壳。
      if (
        this.output instanceof WorkflowNodeResponseOutput &&
        isDbTransactionOutcomeUnknownError(error)
      ) {
        recordPublished();
      }
      throw error;
    }
  }

  /**
   * 派生响应 Scope，不激活 ALS。新流程显式传入新 summary；策略/activity 视图继承当前 summary。
   * 直接共享底层 output，不经过父 Scope 转发；输出策略只允许 AND 收紧。
   */
  getChildContext(overrides: WorkflowNodeResponseScopeOptions = {}): WorkflowNodeResponseContext {
    const parentIsBlocked = this.isBlocked;
    const childIsBlocked = overrides.isBlocked;
    const mergedIsBlocked =
      parentIsBlocked && childIsBlocked
        ? () => parentIsBlocked() || childIsBlocked()
        : (childIsBlocked ?? parentIsBlocked);

    return new WorkflowNodeResponseScope({
      output: this.output,
      workflowRuntimeSummary: overrides.workflowRuntimeSummary ?? this.workflowRuntimeSummary,
      defaultParentId:
        'defaultParentId' in overrides ? overrides.defaultParentId : this.defaultParentId,
      record: this.record && overrides.record !== false,
      emit: this.emit && overrides.emit !== false,
      // 派生独立子流程 summary（如子应用/插件/工具子流程）时断开父节点的 activity 与 onPublished，防止子流程污染或重复记入父节点摘要。
      activity:
        'activity' in overrides
          ? overrides.activity
          : overrides.workflowRuntimeSummary
            ? undefined
            : this.activity,
      onPublished:
        'onPublished' in overrides
          ? overrides.onPublished
          : overrides.workflowRuntimeSummary
            ? undefined
            : this.onPublished,
      isBlocked: mergedIsBlocked
    });
  }
}

/**
 * 协调请求内 nodeResponse 的规范化、writer 写入和 V2 实时发布。
 *
 * 这个对象在一次请求内共享，不持有任何 workflow summary。每层 workflow 通过独立
 * WorkflowNodeResponseScope 更新自己的 summary，并直接调用这个 output。
 */
class WorkflowNodeResponseOutput implements WorkflowNodeResponseOutputLike {
  readonly hasOutput = true;
  private readonly publishedResponseKeys = new Set<string>();
  private readonly writer: WorkflowNodeResponseWriterLike;
  private readonly apiVersion?: 'v1' | 'v2';
  private readonly responseAllData: boolean;
  private readonly responseDetail: boolean;
  private readonly showFullText?: boolean;
  private readonly canDownloadSource?: boolean;
  private readonly isOutLink: boolean;
  private readonly isPlugin: boolean;
  private closed = false;

  constructor({
    writer,
    apiVersion,
    responseAllData = true,
    responseDetail = true,
    showFullText,
    canDownloadSource,
    isPublicShare = false,
    isOutLink = false,
    isPlugin = false
  }: {
    writer: WorkflowNodeResponseWriterLike;
    apiVersion?: 'v1' | 'v2';
    responseAllData?: boolean;
    responseDetail?: boolean;
    showFullText?: boolean;
    canDownloadSource?: boolean;
    isPublicShare?: boolean;
    isOutLink?: boolean;
    isPlugin?: boolean;
  }) {
    this.writer = writer;
    this.apiVersion = apiVersion;
    this.responseAllData = responseAllData;
    this.responseDetail = responseDetail;
    this.showFullText = showFullText;
    this.canDownloadSource = canDownloadSource;
    this.isOutLink = Boolean(isOutLink || isPublicShare);
    this.isPlugin = isPlugin;
  }

  /** 接收一批同一调度步骤产生的响应，保持 writer 的批量写入顺序并发布可见响应。 */
  async publish(inputs: WorkflowNodeResponseInput[]): Promise<ChatHistoryItemResType[]> {
    if (this.closed || inputs.length === 0) return [];

    // 发布时捕获当前运行的通道，不能固定根 writer，也不能在禁流时回退到根。
    // 无 ALS 的受控持久化调用仍可保存详情；只有 emit 且存在当前 writer 才发 SSE。
    const workflowStreamResponse = WorkflowContext.getStore()?.workflowStreamResponse;
    const responses = inputs.map(({ response, parentId }) => {
      const normalizedParentId = response.parentId ?? parentId;

      const normalizedResponse = normalizeNodeResponseChildren({
        ...response,
        ...(normalizedParentId !== undefined ? { parentId: normalizedParentId } : {})
      });
      return removePublishedChildren(normalizedResponse, this.publishedResponseKeys);
    });
    const markPublishedAndEmit = (targetResponses: ChatHistoryItemResType[]) => {
      responses.forEach((response) => {
        if (response.id) {
          this.publishedResponseKeys.add(getNodeResponseIdentityKey(response));
        }
      });

      if (this.closed || this.apiVersion !== 'v2' || !workflowStreamResponse) {
        return;
      }

      const responsesToEmit = targetResponses.filter((_, index) => inputs[index]?.emit !== false);
      this.filterVisibleResponses(responsesToEmit).forEach((response) => {
        workflowStreamResponse(workflowSseEvent.flowNodeResponse(response));
      });
    };

    const responsesToRecord = responses.filter((_, index) => inputs[index]?.record !== false);
    let recordedResponses: ChatHistoryItemResType[] = [];
    if (responsesToRecord.length > 0) {
      try {
        recordedResponses = await this.writer.record(responsesToRecord);
      } catch (error) {
        // 持久化提交结果未知时禁止重放写库，但仍记录已发布键并向 V2 SSE 补发本批实时可见响应。
        if (isDbTransactionOutcomeUnknownError(error)) {
          markPublishedAndEmit(responses);
        }
        throw error;
      }
    }
    let recordedResponseIndex = 0;
    const outputResponses = responses.map((response, index) => {
      if (inputs[index]?.record === false) return response;
      const recordedResponse = recordedResponses[recordedResponseIndex];
      recordedResponseIndex += 1;
      return recordedResponse ?? response;
    });

    markPublishedAndEmit(outputResponses);
    return outputResponses;
  }

  isClosed() {
    return this.closed;
  }

  /**
   * V2 SSE 实时发布与跨代恢复备忘回放的统一出站投影：
   * - 外链工具（`isOutLink && isPlugin`）经 `filterOutLinkPluginNodeResponseData` 剥离排障字段、审核记录并脱敏错误；
   * - 外链/公开分享仅在显式 `showFullText === true` 时随实时帧带出白名单引用，否则 fail-closed 留待终态补丁帧按实际引用 ID 裁剪；
   * - 已鉴权内部完整响应仅剥离内部目标指纹 `externalTargetFingerprint`。
   */
  private filterVisibleResponses(responses: ChatHistoryItemResType[]): ChatHistoryItemResType[] {
    const allowLiveQuotes = this.responseDetail && this.showFullText === true;
    if (this.isOutLink && this.isPlugin) {
      return filterOutLinkPluginNodeResponseData({
        nodeResponses: responses,
        responseDetail: allowLiveQuotes,
        showFullText: allowLiveQuotes,
        canDownloadSource: this.canDownloadSource
      });
    }
    if (this.responseAllData && !this.isOutLink) {
      return stripInternalQuoteFieldsFromNodeResponses(responses);
    }
    return filterNodeResponseTreeData({
      nodeResponses: responses,
      responseDetail: this.isOutLink ? allowLiveQuotes : this.responseDetail,
      showFullText: this.isOutLink ? allowLiveQuotes : (this.showFullText ?? true),
      canDownloadSource: this.canDownloadSource ?? !this.isOutLink,
      isOutLink: this.isOutLink
    });
  }

  emitOnly(responses: ChatHistoryItemResType[]): void {
    if (this.closed || responses.length === 0 || this.apiVersion !== 'v2') {
      return;
    }
    const workflowStreamResponse = WorkflowContext.getStore()?.workflowStreamResponse;
    if (!workflowStreamResponse) {
      return;
    }
    this.filterVisibleResponses(responses).forEach((response) => {
      workflowStreamResponse(workflowSseEvent.flowNodeResponse(response));
    });
  }

  async flush() {
    if (this.closed) return;
    await this.writer.flush();
  }

  getFailedFlushCount(): number {
    return this.writer.getFailedFlushCount();
  }

  async close() {
    this.closed = true;
    await this.writer.close();
  }

  getFlatNodeResponses(): ChatHistoryItemResType[] {
    return this.writer.getFlatNodeResponses();
  }
}
