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

/** Generated asynchronous resource client for {@code chat.histories}. */
public class AsyncChatHistoriesResource {
  protected final FastGPTTransport transport;

  public AsyncChatHistoriesResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
  }

  /**
   * 批量删除会话
   * 物理删除选中的会话及其消息、响应和会话文件。应用 Key 可跨使用者管理绑定应用的会话，无需日志权限。个人密钥与登录成员批量删除普通应用会话仍需日志查看权限。
   */
  public CompletableFuture<Void> batchDelete(ChatHistoriesBatchDeleteParams params) {
    return batchDelete(params, RequestOptions.none());
  }

  /**
   * 批量删除会话
   * 物理删除选中的会话及其消息、响应和会话文件。应用 Key 可跨使用者管理绑定应用的会话，无需日志权限。个人密钥与登录成员批量删除普通应用会话仍需日志查看权限。
   */
  public CompletableFuture<Void> batchDelete(ChatHistoriesBatchDeleteParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.CHAT_HISTORIES_BATCH_DELETE, params, options);
  }

  /**
   * 清空会话
   * 清空所有会话（软删除）
   */
  public CompletableFuture<Void> clear(ChatHistoriesClearParams params) {
    return clear(params, RequestOptions.none());
  }

  /**
   * 清空会话
   * 清空所有会话（软删除）
   */
  public CompletableFuture<Void> clear(ChatHistoriesClearParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.CHAT_HISTORIES_CLEAR, params, options);
  }

  /**
   * 删除单个会话
   * 软删除指定的单个会话，不会物理删除
   */
  public CompletableFuture<Void> delete(ChatHistoriesDeleteParams params) {
    return delete(params, RequestOptions.none());
  }

  /**
   * 删除单个会话
   * 软删除指定的单个会话，不会物理删除
   */
  public CompletableFuture<Void> delete(ChatHistoriesDeleteParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.CHAT_HISTORIES_DELETE, params, options);
  }

  /**
   * 批量获取会话状态（生成中/已读）
   * 按 chatId 批量读取 Redis lease 运行状态，并返回 hasBeenRead、updateTime，用于侧栏轻量轮询同步。读取异常时返回错误，调用方保留上次状态并稍后重试。
   */
  public CompletableFuture<ChatHistoriesGetStatusRes> getStatus(ChatHistoriesGetStatusParams params) {
    return getStatus(params, RequestOptions.none());
  }

  /**
   * 批量获取会话状态（生成中/已读）
   * 按 chatId 批量读取 Redis lease 运行状态，并返回 hasBeenRead、updateTime，用于侧栏轻量轮询同步。读取异常时返回错误，调用方保留上次状态并稍后重试。
   */
  public CompletableFuture<ChatHistoriesGetStatusRes> getStatus(ChatHistoriesGetStatusParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_HISTORIES_GET_STATUS, params, ChatHistoriesGetStatusRes.class, options);
  }

  /**
   * 获取会话列表
   * 分页获取会话列表
   */
  public CompletableFuture<ChatHistoriesListRes> list(ChatHistoriesListParams params) {
    return list(params, RequestOptions.none());
  }

  /**
   * 获取会话列表
   * 分页获取会话列表
   */
  public CompletableFuture<ChatHistoriesListRes> list(ChatHistoriesListParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_HISTORIES_LIST, params, ChatHistoriesListRes.class, options);
  }

  /**
   * 标记会话已读
   * 用户在本页看完回复后调用，同步 Mongo hasBeenRead。App 来源要求应用读取权限，其他来源保留资源写权限；同时校验对应来源的会话访问范围。
   */
  public CompletableFuture<Void> markRead(ChatHistoriesMarkReadParams params) {
    return markRead(params, RequestOptions.none());
  }

  /**
   * 标记会话已读
   * 用户在本页看完回复后调用，同步 Mongo hasBeenRead。App 来源要求应用读取权限，其他来源保留资源写权限；同时校验对应来源的会话访问范围。
   */
  public CompletableFuture<Void> markRead(ChatHistoriesMarkReadParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.CHAT_HISTORIES_MARK_READ, params, options);
  }

  /**
   * 修改会话
   * 修改会话的标题、自定义标题或置顶状态
   */
  public CompletableFuture<Void> update(ChatHistoriesUpdateParams params) {
    return update(params, RequestOptions.none());
  }

  /**
   * 修改会话
   * 修改会话的标题、自定义标题或置顶状态
   */
  public CompletableFuture<Void> update(ChatHistoriesUpdateParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.CHAT_HISTORIES_UPDATE, params, options);
  }
}
