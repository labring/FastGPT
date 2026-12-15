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

/** Generated asynchronous resource client for {@code chat.records}. */
public class AsyncChatRecordsResource {
  protected final FastGPTTransport transport;

  public AsyncChatRecordsResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
  }

  /**
   * 删除对话
   * 通过 JSON Body 软删除指定消息，outLinkAuthData 传对象，contentIds 传数组。同事务清空该会话活跃断点，并将剩余末尾可见 AI 消息上未闭环的交互卡片（pending 及 agentAsk / workflowBuilderPreview）定格为 expired。
   */
  public CompletableFuture<Void> delete(ChatRecordsDeleteParams params) {
    return delete(params, RequestOptions.none());
  }

  /**
   * 删除对话
   * 通过 JSON Body 软删除指定消息，outLinkAuthData 传对象，contentIds 传数组。同事务清空该会话活跃断点，并将剩余末尾可见 AI 消息上未闭环的交互卡片（pending 及 agentAsk / workflowBuilderPreview）定格为 expired。
   */
  public CompletableFuture<Void> delete(ChatRecordsDeleteParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.CHAT_RECORDS_DELETE, params, options);
  }

  /**
   * 获取集合分页引用数据
   * 以链式分页方式获取指定集合的引用数据，支持前后翻页，需要对话访问权限
   */
  public CompletableFuture<ChatRecordsGetCollectionQuotesRes> getCollectionQuotes(ChatRecordsGetCollectionQuotesParams params) {
    return getCollectionQuotes(params, RequestOptions.none());
  }

  /**
   * 获取集合分页引用数据
   * 以链式分页方式获取指定集合的引用数据，支持前后翻页，需要对话访问权限
   */
  public CompletableFuture<ChatRecordsGetCollectionQuotesRes> getCollectionQuotes(ChatRecordsGetCollectionQuotesParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_RECORDS_GET_COLLECTION_QUOTES, params, ChatRecordsGetCollectionQuotesRes.class, options);
  }

  /**
   * 获取对话引用数据
   * 获取指定对话消息的数据集引用列表，需要对话访问权限
   */
  public CompletableFuture<List<ChatRecordsGetQuotesResItem>> getQuotes(ChatRecordsGetQuotesParams params) {
    return getQuotes(params, RequestOptions.none());
  }

  /**
   * 获取对话引用数据
   * 获取指定对话消息的数据集引用列表，需要对话访问权限
   */
  public CompletableFuture<List<ChatRecordsGetQuotesResItem>> getQuotes(ChatRecordsGetQuotesParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_RECORDS_GET_QUOTES, params, new TypeReference<List<ChatRecordsGetQuotesResItem>>() {}.getType(), options);
  }

  /**
   * 获取对话响应详细数据
   * 根据 dataId 获取对话中某条 AI 回复的详细响应数据
   */
  public CompletableFuture<List<ChatRecordsGetResponseDataResItem>> getResponseData(ChatRecordsGetResponseDataParams params) {
    return getResponseData(params, RequestOptions.none());
  }

  /**
   * 获取对话响应详细数据
   * 根据 dataId 获取对话中某条 AI 回复的详细响应数据
   */
  public CompletableFuture<List<ChatRecordsGetResponseDataResItem>> getResponseData(ChatRecordsGetResponseDataParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_RECORDS_GET_RESPONSE_DATA, params, new TypeReference<List<ChatRecordsGetResponseDataResItem>>() {}.getType(), options);
  }

  /**
   * 分页获取对话
   * 分页获取指定会话的对话，支持多种鉴权模式
   */
  public CompletableFuture<ChatRecordsListRes> list(ChatRecordsListParams params) {
    return list(params, RequestOptions.none());
  }

  /**
   * 分页获取对话
   * 分页获取指定会话的对话，支持多种鉴权模式
   */
  public CompletableFuture<ChatRecordsListRes> list(ChatRecordsListParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_RECORDS_LIST, params, ChatRecordsListRes.class, options);
  }

  /**
   * 根据锚点获取对话
   * 默认读取最新消息，按时间正序返回。prevId、nextId、initialId 三选一，也可均不传；角色由方向确定，prevId 定位 Human，nextId 和 initialId 定位 AI。将 prevCursor/nextCursor 直接传入 prevId/nextId；无对应方向的下一页时为 null。为补齐轮次边界，返回条数可能略超 pageSize。支持多种鉴权模式。
   */
  public CompletableFuture<ChatRecordsListByAnchorRes> listByAnchor(ChatRecordsListByAnchorParams params) {
    return listByAnchor(params, RequestOptions.none());
  }

  /**
   * 根据锚点获取对话
   * 默认读取最新消息，按时间正序返回。prevId、nextId、initialId 三选一，也可均不传；角色由方向确定，prevId 定位 Human，nextId 和 initialId 定位 AI。将 prevCursor/nextCursor 直接传入 prevId/nextId；无对应方向的下一页时为 null。为补齐轮次边界，返回条数可能略超 pageSize。支持多种鉴权模式。
   */
  public CompletableFuture<ChatRecordsListByAnchorRes> listByAnchor(ChatRecordsListByAnchorParams params, RequestOptions options) {
    return transport.executeJsonAsync(OperationSpecs.CHAT_RECORDS_LIST_BY_ANCHOR, params, ChatRecordsListByAnchorRes.class, options);
  }
}
