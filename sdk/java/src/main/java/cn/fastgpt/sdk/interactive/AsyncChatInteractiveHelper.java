package cn.fastgpt.sdk.interactive;

import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.ChatCompletionsV2Res;
import cn.fastgpt.sdk.generated.models.ChatMessage;
import cn.fastgpt.sdk.generated.resources.AsyncChatResource;
import cn.fastgpt.sdk.sse.ChatStream;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;

/**
 * Asynchronous workflow human-in-the-loop flat interactive card resumption helper mounted on
 * {@code asyncClient.chat().interactive()}.
 */
public final class AsyncChatInteractiveHelper {
  private final AsyncChatResource chat;

  public AsyncChatInteractiveHelper(AsyncChatResource chat) {
    this.chat = Objects.requireNonNull(chat, "chat must not be null");
  }

  public boolean isInteractivePending(Object result) {
    return ChatInteractiveHelper.isPending(result);
  }

  public InteractivePayload extractInteractive(Object result) {
    return ChatInteractiveHelper.extract(result);
  }

  /** Builds a {@code userSelect} recovery message matching FastGPT's protocol. */
  public ChatMessage buildUserSelectMessage(String selectedValue) {
    return ChatMessage.user(selectedValue);
  }

  /** Builds a {@code userInput} form recovery message matching FastGPT's protocol. */
  public ChatMessage buildUserFormMessage(Map<String, Object> values) {
    return ChatInteractiveHelper.userFormMessage(values);
  }

  public CompletableFuture<ChatCompletionsV2Res> replyUserSelect(ReplyUserSelectParams params) {
    return replyUserSelect(params, RequestOptions.none());
  }

  public CompletableFuture<ChatCompletionsV2Res> replyUserSelect(
      ReplyUserSelectParams params, RequestOptions options) {
    return chat.completionsV2(
        Objects.requireNonNull(params, "params must not be null").toCompletionParams(), options);
  }

  public CompletableFuture<ChatStream> replyUserSelectStream(ReplyUserSelectParams params) {
    return replyUserSelectStream(params, RequestOptions.none());
  }

  public CompletableFuture<ChatStream> replyUserSelectStream(
      ReplyUserSelectParams params, RequestOptions options) {
    return chat.completionsV2Stream(
        Objects.requireNonNull(params, "params must not be null").toCompletionParams(), options);
  }

  public CompletableFuture<ChatCompletionsV2Res> replyUserForm(ReplyUserFormParams params) {
    return replyUserForm(params, RequestOptions.none());
  }

  public CompletableFuture<ChatCompletionsV2Res> replyUserForm(
      ReplyUserFormParams params, RequestOptions options) {
    return chat.completionsV2(
        Objects.requireNonNull(params, "params must not be null").toCompletionParams(), options);
  }

  public CompletableFuture<ChatStream> replyUserFormStream(ReplyUserFormParams params) {
    return replyUserFormStream(params, RequestOptions.none());
  }

  public CompletableFuture<ChatStream> replyUserFormStream(
      ReplyUserFormParams params, RequestOptions options) {
    return chat.completionsV2Stream(
        Objects.requireNonNull(params, "params must not be null").toCompletionParams(), options);
  }
}
