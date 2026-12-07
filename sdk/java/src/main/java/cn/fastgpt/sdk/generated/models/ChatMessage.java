package cn.fastgpt.sdk.generated.models;

import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.annotation.JsonValue;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Chat completion message union supporting system, user, assistant, tool, and custom role entries.
 */
public sealed interface ChatMessage
    permits ChatMessage.RoleMessage, ChatMessage.RawMessage {

  static ChatMessage system(String content) {
    return new RoleMessage("system", content, null, null);
  }

  static ChatMessage user(String content) {
    return new RoleMessage("user", content, null, null);
  }

  static ChatMessage user(List<Map<String, Object>> parts) {
    return new RoleMessage("user", parts, null, null);
  }

  static ChatMessage assistant(String content) {
    return new RoleMessage("assistant", content, null, null);
  }

  static ChatMessage assistant(String content, String reasoningText) {
    return new RoleMessage("assistant", content, null, reasoningText);
  }

  static ChatMessage tool(String toolCallId, String content) {
    return new RoleMessage("tool", content, toolCallId, null);
  }

  static ChatMessage raw(Map<String, Object> fields) {
    return new RawMessage(fields);
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  final class RoleMessage implements ChatMessage {
    @JsonProperty("role")
    private final String role;

    @JsonProperty("content")
    private final Object content;

    @JsonProperty("tool_call_id")
    private final String toolCallId;

    @JsonProperty("reasoning_text")
    private final String reasoningText;

    private final Map<String, Object> extra = new LinkedHashMap<>();

    public RoleMessage(String role, Object content, String toolCallId, String reasoningText) {
      this.role = Objects.requireNonNull(role, "role must not be null");
      this.content = content;
      this.toolCallId = toolCallId;
      this.reasoningText = reasoningText;
    }

    @JsonProperty("role")
    public String role() {
      return role;
    }

    @JsonProperty("content")
    public Object content() {
      return content;
    }

    @JsonProperty("tool_call_id")
    public String toolCallId() {
      return toolCallId;
    }

    @JsonProperty("reasoning_text")
    public String reasoningText() {
      return reasoningText;
    }

    public RoleMessage withExtra(String key, Object value) {
      if (key != null && !key.isBlank()) {
        this.extra.put(key, value);
      }
      return this;
    }

    @JsonAnyGetter
    public Map<String, Object> extra() {
      return Collections.unmodifiableMap(extra);
    }
  }

  final class RawMessage implements ChatMessage {
    private final Map<String, Object> value;

    public RawMessage(Map<String, Object> value) {
      this.value =
          value == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(value));
    }

    @JsonValue
    public Map<String, Object> value() {
      return value;
    }
  }
}
