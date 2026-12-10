package cn.fastgpt.sdk.interactive;

import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.errors.FastGPTBadRequestException;
import cn.fastgpt.sdk.generated.models.ChatCompletionsV2Params;
import cn.fastgpt.sdk.generated.models.ChatCompletionsV2Res;
import cn.fastgpt.sdk.generated.models.ChatMessage;
import cn.fastgpt.sdk.generated.resources.ChatResource;
import cn.fastgpt.sdk.sse.ChatSseEvent;
import cn.fastgpt.sdk.sse.ChatStream;
import cn.fastgpt.sdk.sse.ChatStreamFinalResult;
import cn.fastgpt.sdk.transport.JsonCodec;
import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Synchronous workflow human-in-the-loop flat interactive card detection and resumption helper
 * mounted on {@code client.chat().interactive()}.
 */
public final class ChatInteractiveHelper {
  private final ChatResource chat;

  public ChatInteractiveHelper(ChatResource chat) {
    this.chat = Objects.requireNonNull(chat, "chat must not be null");
  }

  /** Reports whether {@code result} contains a pending workflow interactive pause. */
  public boolean isInteractivePending(Object result) {
    return isPending(result);
  }

  /**
   * Extracts a normalized {@link InteractivePayload} from a completion response, stream result,
   * SSE event, {@link JsonNode}, or raw JSON map; returns {@code null} if none is present.
   */
  public InteractivePayload extractInteractive(Object result) {
    return extract(result);
  }

  /** Builds a {@code userSelect} recovery message matching FastGPT's protocol. */
  public ChatMessage buildUserSelectMessage(String selectedValue) {
    return ChatMessage.user(selectedValue);
  }

  /** Builds a {@code userInput} form recovery message matching FastGPT's protocol. */
  public ChatMessage buildUserFormMessage(Map<String, Object> values) {
    return userFormMessage(values);
  }

  static ChatMessage userFormMessage(Map<String, Object> values) {
    try {
      return ChatMessage.user(JsonCodec.writeValueAsString(values == null ? Map.of() : values));
    } catch (IOException ex) {
      throw new FastGPTBadRequestException(
          "Failed to encode userInput form values as JSON",
          400, 0, "BAD_REQUEST", "", "", null, ex, List.of());
    }
  }

  public ChatCompletionsV2Res replyUserSelect(ReplyUserSelectParams params) {
    return replyUserSelect(params, RequestOptions.none());
  }

  public ChatCompletionsV2Res replyUserSelect(ReplyUserSelectParams params, RequestOptions options) {
    return chat.completionsV2(toSelectCompletionParams(params), options);
  }

  public ChatStream replyUserSelectStream(ReplyUserSelectParams params) {
    return replyUserSelectStream(params, RequestOptions.none());
  }

  public ChatStream replyUserSelectStream(ReplyUserSelectParams params, RequestOptions options) {
    return chat.completionsV2Stream(toSelectCompletionParams(params), options);
  }

  public ChatCompletionsV2Res replyUserForm(ReplyUserFormParams params) {
    return replyUserForm(params, RequestOptions.none());
  }

  public ChatCompletionsV2Res replyUserForm(ReplyUserFormParams params, RequestOptions options) {
    return chat.completionsV2(toFormCompletionParams(params), options);
  }

  public ChatStream replyUserFormStream(ReplyUserFormParams params) {
    return replyUserFormStream(params, RequestOptions.none());
  }

  public ChatStream replyUserFormStream(ReplyUserFormParams params, RequestOptions options) {
    return chat.completionsV2Stream(toFormCompletionParams(params), options);
  }

  static ChatCompletionsV2Params toSelectCompletionParams(ReplyUserSelectParams params) {
    Objects.requireNonNull(params, "params must not be null");
    return ChatCompletionsV2Params.builder()
        .appIdField(params.appId())
        .chatId(params.chatId())
        .messages(List.of(ChatMessage.user(params.value())))
        .interruptIdField(params.interruptId())
        .metadataField(params.metadata())
        .variablesField(params.variables())
        .responseChatItemIdField(params.responseChatItemId())
        .detailField(params.detail())
        .retainDatasetCiteField(params.retainDatasetCite())
        .showSkillReferencesField(params.showSkillReferences())
        .customUidField(params.customUid())
        .authProxyField(params.authProxy())
        .build();
  }

  static ChatCompletionsV2Params toFormCompletionParams(ReplyUserFormParams params) {
    Objects.requireNonNull(params, "params must not be null");
    return ChatCompletionsV2Params.builder()
        .appIdField(params.appId())
        .chatId(params.chatId())
        .messages(List.of(userFormMessage(params.values())))
        .interruptIdField(params.interruptId())
        .metadataField(params.metadata())
        .variablesField(params.variables())
        .responseChatItemIdField(params.responseChatItemId())
        .detailField(params.detail())
        .retainDatasetCiteField(params.retainDatasetCite())
        .showSkillReferencesField(params.showSkillReferences())
        .customUidField(params.customUid())
        .authProxyField(params.authProxy())
        .build();
  }

  public static boolean isPending(Object result) {
    InteractivePayload payload = extract(result);
    return payload != null && payload.isPending();
  }

  public static InteractivePayload extract(Object result) {
    if (result == null) return null;
    if (result instanceof InteractivePayload payload) return payload;
    if (result instanceof ChatStreamFinalResult finalResult) {
      return finalResult.interactive() != null
          ? finalResult.interactive()
          : InteractivePayload.parse(finalResult.rawInteractive());
    }
    if (result instanceof ChatSseEvent event) {
      return event instanceof ChatSseEvent.Interactive ie
          ? (ie.interactive() != null ? ie.interactive() : InteractivePayload.parse(ie.value()))
          : null;
    }
    if (result instanceof ChatCompletionsV2Res completion) {
      return extractFromCompletion(completion);
    }
    if (result instanceof JsonNode node) {
      return extractFromJsonNode(node);
    }
    try {
      return extractFromJsonNode(JsonCodec.readTree(JsonCodec.writeValueAsBytes(result)));
    } catch (IOException ignored) {
      return null;
    }
  }

  private static InteractivePayload extractFromCompletion(ChatCompletionsV2Res completion) {
    if (completion.choices() == null || completion.choices().isEmpty()) return null;
    var choice = completion.choices().get(0);
    if (choice == null || choice.message() == null || choice.message().content() == null) {
      return null;
    }
    return extractFromContentParts(choice.message().content().rawJson());
  }

  private static InteractivePayload extractFromJsonNode(JsonNode node) {
    if (node == null || !node.isObject()) return null;
    if (node.has("interactive")) {
      InteractivePayload top = InteractivePayload.parse(node.get("interactive"));
      if (top != null) return top;
    }
    InteractivePayload direct = InteractivePayload.parse(node);
    if (direct != null) return direct;
    JsonNode choices = node.path("choices");
    return choices.isArray() && !choices.isEmpty()
        ? extractFromContentParts(choices.get(0).path("message").path("content"))
        : null;
  }

  private static InteractivePayload extractFromContentParts(JsonNode content) {
    if (content == null || !content.isArray()) return null;
    for (JsonNode part : content) {
      if (part.isObject() && part.has("interactive")) {
        InteractivePayload parsed = InteractivePayload.parse(part.get("interactive"));
        if (parsed != null) return parsed;
      }
    }
    return null;
  }
}
