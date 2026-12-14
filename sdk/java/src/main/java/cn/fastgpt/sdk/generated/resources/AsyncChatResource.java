package cn.fastgpt.sdk.generated.resources;

import cn.fastgpt.sdk.BinaryStream;
import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.*;
import cn.fastgpt.sdk.sse.ChatStream;
import cn.fastgpt.sdk.transport.FastGPTTransport;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;

/** Generated asynchronous resource client for {@code chat}. */
public class AsyncChatResource {
  protected final FastGPTTransport transport;
  private final AsyncChatFeedbacksResource feedbacks;
  private final AsyncChatHistoriesResource histories;
  private final AsyncChatRecordsResource records;

  public AsyncChatResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
    this.feedbacks = new AsyncChatFeedbacksResource(transport);
    this.histories = new AsyncChatHistoriesResource(transport);
    this.records = new AsyncChatRecordsResource(transport);
  }

  public AsyncChatFeedbacksResource feedbacks() {
    return feedbacks;
  }

  public AsyncChatHistoriesResource histories() {
    return histories;
  }

  public AsyncChatRecordsResource records() {
    return records;
  }

  /**
   * 发起会话 v2
   * v2 对话接口兼容 GPT 的接口规范。
   * **密钥使用规范**
   * - 使用 APIKey 鉴权。调用 `chat/completions` 时，推荐在请求体传入 `body.appId`。
   * - 为兼容 OpenAI SDK，也支持 `Authorization: Bearer &lt;apiKey&gt;-&lt;appId&gt;`，此时不需要传递 `body.appId`。
   * - 有些 SDK 调用时，`BaseUrl` 需要添加 `v1` 路径，有些不需要，如果出现 404 情况，可补充 `v1` 重试。
   * - appId 的优先级：`body.appId` , `&lt;apiKey&gt;-&lt;appId&gt;` , `apikey 关联的 appId(旧版适配)`
   * **注意事项**
   * - 接入方后端可传入 `customUid` 标记自己的使用者，值会传递给工作流的 `userId`；它不改变 API Key 的鉴权成员，且与 `authProxy` 互斥。最长 1024 字符，空字符串使用默认成员身份。（FastGPT 4.18.0 及以上版本支持）
   * - 如需通过 `authProxy` 代理团队成员身份，需要团队所有者在创建或编辑该 key 时开启 `authProxy`；代理身份仍需要具备目标应用和会话权限。（仅适用于 FastGPT &gt;= v4.15.0）
   * - 传入的 `model`，`temperature` 等参数字段均无效，这些字段由编排决定，不会根据 API 参数改变。
   * - 不会返回实际消耗 `Token` 值，如果需要，可以设置 `detail=true`，并手动计算 `responseData` 里的 `tokens` 值。
   * **chatId 行为**
   * - 不传入（或为空）：不使用 FastGPT 提供的上下文功能，完全通过传入的 `messages` 构建上下文。
   * - 非空字符串：使用 chatId 进行对话，自动从 FastGPT 数据库取会话中的对话，并使用 `messages` 数组最后一个内容作为用户问题，其余 message 会被忽略。请自行确保 chatId 唯一，长度最多 1024 字符。
   * **stream / detail 组合**
   * - `detail=false, stream=false`：返回精简 JSON（仅 `choices/usage/id` 等）。
   * - `detail=false, stream=true`：返回兼容 GPT 的 SSE 流，只包含答案 chunk 和结束标记。
   * - `detail=true, stream=false`：在 JSON 中额外包含 `responseData`（各节点详细信息）和 `newVariables`。
   * - `detail=true, stream=true`：返回多 event 的 SSE 流（`answer` / `flowNodeStatus` / `flowNodeResponse` / `workflowDuration` 等）。
   * Share 调用沿用相同的逐条事件协议，但会先按分享配置过滤公共字段；引用、运行状态和技能引用分别受 `showCite`、`showRunningStatus`、`showSkillReferences` 控制，知识库源文件下载仍受分享下载权限控制。
   * **交互节点**
   * 如果工作流中包含交互节点，需要设置 `detail=true`：
   * - `stream=true`：可从 `event=interactive` 数据中获取交互节点的配置。
   * - `stream=false`：可从 `choices[].message.content` 中获取包含 `interactive` 字段的元素。
   * 无论交互发生在顶层工作流、嵌套子流程、循环还是工具调用内部，服务端都会将断点运行态保存在独立的 workflow_checkpoints 集合，并向客户端统一返回扁平交互卡片（不含嵌套包装和内部运行态字段）：SSE `event=interactive` 返回包含 `type`、`params`、`interruptId`、`continuationMode`、`status`（以及可选 `sourceNodeId` / `parentToolCallId` / `pendingInterruptCount`）的扁平卡片；非流式响应中的 `choices[].message.content[].interactive` 仅保留展示字段 `{ type, params }`。
   * 接收到交互节点信息后，可以根据数据进行 UI 渲染并引导用户输入/选择，然后再次调用本接口继续工作流（可通过可选字段 `interruptId` 精确指定目标交互，或传 `interruptAction: "cancel"` 显式取消并放弃挂起断点）：
   * - 用户选择：直接将选择结果作为 user message 的 content 传入。
   * - 表单输入：将输入内容以对象形式序列化为字符串，作为 user message 的 content 传入；务必确保 `chatId` 一致。
   */
  public CompletableFuture<ChatCompletionsV2Res> completionsV2(ChatCompletionsV2Params params) {
    return completionsV2(params, RequestOptions.none());
  }

  /**
   * 发起会话 v2
   * v2 对话接口兼容 GPT 的接口规范。
   * **密钥使用规范**
   * - 使用 APIKey 鉴权。调用 `chat/completions` 时，推荐在请求体传入 `body.appId`。
   * - 为兼容 OpenAI SDK，也支持 `Authorization: Bearer &lt;apiKey&gt;-&lt;appId&gt;`，此时不需要传递 `body.appId`。
   * - 有些 SDK 调用时，`BaseUrl` 需要添加 `v1` 路径，有些不需要，如果出现 404 情况，可补充 `v1` 重试。
   * - appId 的优先级：`body.appId` , `&lt;apiKey&gt;-&lt;appId&gt;` , `apikey 关联的 appId(旧版适配)`
   * **注意事项**
   * - 接入方后端可传入 `customUid` 标记自己的使用者，值会传递给工作流的 `userId`；它不改变 API Key 的鉴权成员，且与 `authProxy` 互斥。最长 1024 字符，空字符串使用默认成员身份。（FastGPT 4.18.0 及以上版本支持）
   * - 如需通过 `authProxy` 代理团队成员身份，需要团队所有者在创建或编辑该 key 时开启 `authProxy`；代理身份仍需要具备目标应用和会话权限。（仅适用于 FastGPT &gt;= v4.15.0）
   * - 传入的 `model`，`temperature` 等参数字段均无效，这些字段由编排决定，不会根据 API 参数改变。
   * - 不会返回实际消耗 `Token` 值，如果需要，可以设置 `detail=true`，并手动计算 `responseData` 里的 `tokens` 值。
   * **chatId 行为**
   * - 不传入（或为空）：不使用 FastGPT 提供的上下文功能，完全通过传入的 `messages` 构建上下文。
   * - 非空字符串：使用 chatId 进行对话，自动从 FastGPT 数据库取会话中的对话，并使用 `messages` 数组最后一个内容作为用户问题，其余 message 会被忽略。请自行确保 chatId 唯一，长度最多 1024 字符。
   * **stream / detail 组合**
   * - `detail=false, stream=false`：返回精简 JSON（仅 `choices/usage/id` 等）。
   * - `detail=false, stream=true`：返回兼容 GPT 的 SSE 流，只包含答案 chunk 和结束标记。
   * - `detail=true, stream=false`：在 JSON 中额外包含 `responseData`（各节点详细信息）和 `newVariables`。
   * - `detail=true, stream=true`：返回多 event 的 SSE 流（`answer` / `flowNodeStatus` / `flowNodeResponse` / `workflowDuration` 等）。
   * Share 调用沿用相同的逐条事件协议，但会先按分享配置过滤公共字段；引用、运行状态和技能引用分别受 `showCite`、`showRunningStatus`、`showSkillReferences` 控制，知识库源文件下载仍受分享下载权限控制。
   * **交互节点**
   * 如果工作流中包含交互节点，需要设置 `detail=true`：
   * - `stream=true`：可从 `event=interactive` 数据中获取交互节点的配置。
   * - `stream=false`：可从 `choices[].message.content` 中获取包含 `interactive` 字段的元素。
   * 无论交互发生在顶层工作流、嵌套子流程、循环还是工具调用内部，服务端都会将断点运行态保存在独立的 workflow_checkpoints 集合，并向客户端统一返回扁平交互卡片（不含嵌套包装和内部运行态字段）：SSE `event=interactive` 返回包含 `type`、`params`、`interruptId`、`continuationMode`、`status`（以及可选 `sourceNodeId` / `parentToolCallId` / `pendingInterruptCount`）的扁平卡片；非流式响应中的 `choices[].message.content[].interactive` 仅保留展示字段 `{ type, params }`。
   * 接收到交互节点信息后，可以根据数据进行 UI 渲染并引导用户输入/选择，然后再次调用本接口继续工作流（可通过可选字段 `interruptId` 精确指定目标交互，或传 `interruptAction: "cancel"` 显式取消并放弃挂起断点）：
   * - 用户选择：直接将选择结果作为 user message 的 content 传入。
   * - 表单输入：将输入内容以对象形式序列化为字符串，作为 user message 的 content 传入；务必确保 `chatId` 一致。
   */
  public CompletableFuture<ChatCompletionsV2Res> completionsV2(ChatCompletionsV2Params params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_COMPLETIONS_V2, params, Map.of("stream", Boolean.FALSE), ChatCompletionsV2Res.class, options);
  }

  /**
   * 发起会话 v2 (SSE streaming response).
   */
  public CompletableFuture<ChatStream> completionsV2Stream(ChatCompletionsV2Params params) {
    return completionsV2Stream(params, RequestOptions.none());
  }

  /**
   * 发起会话 v2 (SSE streaming response).
   */
  public CompletableFuture<ChatStream> completionsV2Stream(ChatCompletionsV2Params params, RequestOptions options) {
    return transport.executeSseAsync(OperationSpecs.CHAT_COMPLETIONS_V2, params, Map.of("stream", Boolean.TRUE), options, true);
  }

  /**
   * 初始化应用或 Skill 调试会话
   * 初始化应用会话或 Skill 编辑调试会话，返回会话配置、变量和已有会话状态。
   * Query 身份二选一：应用会话传 appId；Skill 调试会话传 skillId，两种模式均需传 chatId。使用登录态或接口允许的 API Key 鉴权；同时传入 appId 和 skillId 时优先使用 skillId。
   * 应用辅助生成会话通过 appId 与 sourceType 指定，sourceType 支持 chatAgentHelper、workflowBuilder；普通应用会话省略 sourceType。
   * 外链分享会话使用 GET /api/core/chat/outLink/init，传入 JSON 序列化的 outLinkAuthData。
   * Skill 编辑沙盒的启动、恢复或复用使用 POST /api/core/ai/skill/runtime/init，与本接口的会话初始化用途不同。
   */
  public CompletableFuture<ChatInitRes> init(ChatInitParams params) {
    return init(params, RequestOptions.none());
  }

  /**
   * 初始化应用或 Skill 调试会话
   * 初始化应用会话或 Skill 编辑调试会话，返回会话配置、变量和已有会话状态。
   * Query 身份二选一：应用会话传 appId；Skill 调试会话传 skillId，两种模式均需传 chatId。使用登录态或接口允许的 API Key 鉴权；同时传入 appId 和 skillId 时优先使用 skillId。
   * 应用辅助生成会话通过 appId 与 sourceType 指定，sourceType 支持 chatAgentHelper、workflowBuilder；普通应用会话省略 sourceType。
   * 外链分享会话使用 GET /api/core/chat/outLink/init，传入 JSON 序列化的 outLinkAuthData。
   * Skill 编辑沙盒的启动、恢复或复用使用 POST /api/core/ai/skill/runtime/init，与本接口的会话初始化用途不同。
   */
  public CompletableFuture<ChatInitRes> init(ChatInitParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_INIT, params, ChatInitRes.class, options);
  }

  /**
   * 停止会话
   * 为正在运行的会话写入停止标记并立即返回。客户端收到成功响应后应中断当前流式请求。
   * 工作流会在后续安全检查点停止调度；HTTP 请求等无法主动中断的当前节点仍需等待其自行结束。
   */
  public CompletableFuture<ChatStopRes> stop(ChatStopParams params) {
    return stop(params, RequestOptions.none());
  }

  /**
   * 停止会话
   * 为正在运行的会话写入停止标记并立即返回。客户端收到成功响应后应中断当前流式请求。
   * 工作流会在后续安全检查点停止调度；HTTP 请求等无法主动中断的当前节点仍需等待其自行结束。
   */
  public CompletableFuture<ChatStopRes> stop(ChatStopParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_STOP, params, ChatStopRes.class, options);
  }
}
