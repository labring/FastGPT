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

/** Generated asynchronous resource client for {@code chat.feedbacks}. */
public class AsyncChatFeedbacksResource {
  protected final FastGPTTransport transport;

  public AsyncChatFeedbacksResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
  }

  /**
   * 添加/更新用户反馈
   * 用户对消息添加或更新好评/差评反馈
   */
  public CompletableFuture<Void> updateUser(ChatFeedbacksUpdateUserParams params) {
    return updateUser(params, RequestOptions.none());
  }

  /**
   * 添加/更新用户反馈
   * 用户对消息添加或更新好评/差评反馈
   */
  public CompletableFuture<Void> updateUser(ChatFeedbacksUpdateUserParams params, RequestOptions options) {
    return transport.executeVoidAsync(OperationSpecs.CHAT_FEEDBACKS_UPDATE_USER, params, options);
  }
}
