package cn.fastgpt.sdk.interactive;

import cn.fastgpt.sdk.JsonField;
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
 * Synchronous workflow human-in-the-loop pause detection, unwrapping, and resumption helper
 * mounted on {@code client.chat().interactive()}.
 */
public final class ChatInteractiveHelper {
  private final ChatResource chat;

  public ChatInteractiveHelper(ChatResource chat) {
    this.chat = Objects.requireNonNull(chat, "chat must not be null");
  }

  /** Reports whether {@code result} contains a pending workflow interactive pause. */
  public boolean isInteractivePending(Object result) {
    return extractInteractive(result) != null;
  }

  /**
   * Extracts a normalized {@link InteractivePayload} from a completion response, stream result,
   * SSE event, {@link JsonNode}, or raw JSON map; returns {@code null} if none is pending.
   */
  public InteractivePayload extractInteractive(Object result) {
    return extract(result);
  }

  /** Unwraps nested {@code childrenResponse} wrappers to return the innermost prompt. */
  public InteractivePayload unwrapInteractive(InteractivePayload payload) {
    return payload == null ? null : payload.unwrap();
  }

  /** Builds a {@code userSelect} recovery message matching FastGPT's protocol. */
  public ChatMessage buildUserSelectMessage(String selectedValue) {
    return ChatMessage.user(selectedValue);
  }

  /** Builds a {@code userInput} form recovery message matching FastGPT's protocol. */
  public ChatMessage buildUserFormMessage(Map<String, Object> values) {
    try {
      String encoded = JsonCodec.writeValueAsString(values == null ? Map.of() : values);
      return ChatMessage.user(encoded);
    } catch (IOException ex) {
      throw new FastGPTBadRequestException(
          "Failed to encode userInput form values as JSON",
          400,
          0,
          "BAD_REQUEST",
          "",
          "",
          null,
          ex,
          List.of());
    }
  }

  public ChatCompletionsV2Res replyUserSelect(ReplyUserSelectParams params) {
    return replyUserSelect(params, RequestOptions.none());
  }

  public ChatCompletionsV2Res replyUserSelect(
      ReplyUserSelectParams params, RequestOptions options) {
    return chat.completionsV2(toSelectCompletionParams(params), options);
  }

  public ChatStream replyUserSelectStream(ReplyUserSelectParams params) {
    return replyUserSelectStream(params, RequestOptions.none());
  }

  public ChatStream replyUserSelectStream(
      ReplyUserSelectParams params, RequestOptions options) {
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
    String encoded;
    try {
      encoded = JsonCodec.writeValueAsString(params.values());
    } catch (IOException ex) {
      throw new FastGPTBadRequestException(
          "Failed to encode userInput form values as JSON",
          400,
          0,
          "BAD_REQUEST",
          "",
          "",
          null,
          ex,
          List.of());
    }
    return ChatCompletionsV2Params.builder()
        .appIdField(params.appId())
        .chatId(params.chatId())
        .messages(List.of(ChatMessage.user(encoded)))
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

  public static InteractivePayload extract(Object result) {
    if (result == null) {
      return null;
    }
    if (result instanceof InteractivePayload payload) {
      return payload;
    }
    if (result instanceof ChatStreamFinalResult finalResult) {
      if (finalResult.interactive() != null) {
        return finalResult.interactive();
      }
      return InteractivePayload.parse(finalResult.rawInteractive());
    }
    if (result instanceof ChatSseEvent.Interactive event) {
      if (event.interactive() != null) {
        return event.interactive();
      }
      return InteractivePayload.parse(event.value());
    }
    if (result instanceof ChatCompletionsV2Res completion) {
      return extractFromCompletion(completion);
    }
    if (result instanceof JsonNode node) {
      return extractFromJsonNode(node);
    }
    try {
      byte[] rawBytes = JsonCodec.writeValueAsBytes(result);
      return extractFromJsonNode(JsonCodec.readTree(rawBytes));
    } catch (IOException ignored) {
      return null;
    }
  }

  private static InteractivePayload extractFromCompletion(ChatCompletionsV2Res completion) {
    if (completion.choices() == null || completion.choices().isEmpty()) {
      return null;
    }
    ChatCompletionsV2Res.ChatCompletionsV2ResChoicesItem choice = completion.choices().get(0);
    if (choice == null || choice.message() == null || choice.message().content() == null) {
      return null;
    }
    ChatCompletionsV2Res.ChatCompletionsV2ResChoicesItemMessageContent content =
        choice.message().content();
    if (content.rawJson() != null && content.rawJson().isArray()) {
      for (JsonNode part : content.rawJson()) {
        if (part.isObject() && part.has("interactive")) {
          InteractivePayload parsed = InteractivePayload.parse(part.get("interactive"));
          if (parsed != null) {
            return parsed;
          }
        }
      }
    }
    return null;
  }

  private static InteractivePayload extractFromJsonNode(JsonNode node) {
    if (node == null || !node.isObject()) {
      return null;
    }
    if (node.has("interactive")) {
      InteractivePayload top = InteractivePayload.parse(node.get("interactive"));
      if (top != null) {
        return top;
      }
    }
    InteractivePayload direct = InteractivePayload.parse(node);
    if (direct != null && direct.type() != InteractiveType.UNKNOWN) {
      return direct;
    }
    JsonNode choices = node.path("choices");
    if (choices.isArray() && !choices.isEmpty()) {
      JsonNode content = choices.get(0).path("message").path("content");
      if (content.isArray()) {
        for (JsonNode part : content) {
          if (part.isObject() && part.has("interactive")) {
            InteractivePayload parsed = InteractivePayload.parse(part.get("interactive"));
            if (parsed != null) {
              return parsed;
            }
          }
        }
      }
    }
    return null;
  }
}
