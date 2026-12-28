package cn.fastgpt.sdk.generated.models;

import cn.fastgpt.sdk.AuthProxy;
import cn.fastgpt.sdk.FileUpload;
import cn.fastgpt.sdk.JsonField;
import cn.fastgpt.sdk.transport.JsonCodec;
import cn.fastgpt.sdk.transport.MultipartPayloadSource;
import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.annotation.JsonValue;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

/**
 * ChatCompletionsV2Res represents the response payload for {@code chat.completionsV2} (POST /v2/chat/completions).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ChatCompletionsV2Res {
  @JsonProperty("id")
  private String id;

  @JsonProperty("title")
  private String title;

  @JsonProperty("model")
  private String model;

  @JsonProperty("usage")
  private ChatCompletionsV2ResUsage usage;

  @JsonProperty("choices")
  private List<ChatCompletionsV2ResChoicesItem> choices;

  @JsonProperty("responseData")
  private List<Map<String, Object>> responseData;

  @JsonProperty("newVariables")
  private Map<String, Object> newVariables;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ChatCompletionsV2Res() {}

  /**
   * 对话 ID（chatId）
   */
  @JsonProperty("id")
  public String id() {
    return id;
  }

  /**
   * 未命名会话标题生成成功时返回的对话标题
   */
  @JsonProperty("title")
  public String title() {
    return title;
  }

  /**
   * 模型名称，v1 接口固定为空字符串
   * Fixed value: "".
   */
  @JsonProperty("model")
  public String model() {
    return model;
  }

  /**
   * Token 用量。v1 接口为占位值，需要时请从 responseData 计算
   */
  @JsonProperty("usage")
  public ChatCompletionsV2ResUsage usage() {
    return usage;
  }

  /**
   * 回复选项列表
   */
  @JsonProperty("choices")
  public List<ChatCompletionsV2ResChoicesItem> choices() {
    return choices;
  }

  /**
   * 各节点详细响应数据（仅 detail=true 时返回）。每项是一个节点的执行结果，常见字段如 moduleName / moduleType / runningTime / quoteList 等
   */
  @JsonProperty("responseData")
  public List<Map<String, Object>> responseData() {
    return responseData;
  }

  /**
   * 工作流执行后更新的变量（仅 detail=true 时返回）
   */
  @JsonProperty("newVariables")
  public Map<String, Object> newVariables() {
    return newVariables;
  }

  @JsonAnySetter
  void putAdditionalProperty(String key, Object value) {
    if (key != null) {
      this.additionalProperties.put(key, value);
    }
  }

  @JsonAnyGetter
  public Map<String, Object> additionalProperties() {
    return Collections.unmodifiableMap(additionalProperties);
  }

  /**
   * Token 用量。v1 接口为占位值，需要时请从 responseData 计算
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatCompletionsV2ResUsage {
    @JsonProperty("prompt_tokens")
    private Long promptTokens;

    @JsonProperty("completion_tokens")
    private Long completionTokens;

    @JsonProperty("total_tokens")
    private Long totalTokens;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatCompletionsV2ResUsage() {}

    /**
     * 固定为 1，需要从 detail 中计算每一个节点的token数
     * Fixed value: 1.
     */
    @JsonProperty("prompt_tokens")
    public Long promptTokens() {
      return promptTokens;
    }

    /**
     * 固定为 1，需要从 detail 中计算每一个节点的token数
     * Fixed value: 1.
     */
    @JsonProperty("completion_tokens")
    public Long completionTokens() {
      return completionTokens;
    }

    /**
     * 固定为 1，需要从 detail 中计算每一个节点的token数
     * Fixed value: 1.
     */
    @JsonProperty("total_tokens")
    public Long totalTokens() {
      return totalTokens;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 消息内容。普通对话为字符串；detail=true 或工作流命中交互节点时，可能为按字段名区分的对象数组（如 text / interactive / tool / file / reasoning）。v1 会额外补充 type 字段，取值为 text / interactive / tool / file / reasoning；v2 不补充 type。当元素包含 interactive 字段时，返回扁平客户端交互卡片（{ type, params, interruptId, status, nodeName? }），不包含任何服务端检查点或内部关联字段
   */
  public static final class ChatCompletionsV2ResChoicesItemMessageContent {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatCompletionsV2ResChoicesItemMessageContent(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatCompletionsV2ResChoicesItemMessageContent fromJson(JsonNode rawJson) {
      return new ChatCompletionsV2ResChoicesItemMessageContent(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isText() {
      return rawJson != null && rawJson.isTextual();
    }

    public Optional<String> asText() {
      return isText() ? Optional.of(rawJson.asText()) : Optional.empty();
    }

    public String text() {
      return isText() ? rawJson.asText() : null;
    }

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<Map<String, Object>>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<Map<String, Object>>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<Map<String, Object>> list() {
      return asList().orElse(null);
    }
  }

  /**
   * 助手消息
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatCompletionsV2ResChoicesItemMessage {
    @JsonProperty("role")
    private String role;

    @JsonProperty("content")
    private ChatCompletionsV2ResChoicesItemMessageContent content;

    @JsonProperty("reasoning_content")
    private String reasoningContent;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatCompletionsV2ResChoicesItemMessage() {}

    /**
     * 消息角色
     * Fixed value: "assistant".
     */
    @JsonProperty("role")
    public String role() {
      return role;
    }

    /**
     * 消息内容。普通对话为字符串；detail=true 或工作流命中交互节点时，可能为按字段名区分的对象数组（如 text / interactive / tool / file / reasoning）。v1 会额外补充 type 字段，取值为 text / interactive / tool / file / reasoning；v2 不补充 type。当元素包含 interactive 字段时，返回扁平客户端交互卡片（{ type, params, interruptId, status, nodeName? }），不包含任何服务端检查点或内部关联字段
     */
    @JsonProperty("content")
    public ChatCompletionsV2ResChoicesItemMessageContent content() {
      return content;
    }

    /**
     * 思考过程内容（仅推理模型有）
     */
    @JsonProperty("reasoning_content")
    public String reasoningContent() {
      return reasoningContent;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatCompletionsV2ResChoicesItem {
    @JsonProperty("message")
    private ChatCompletionsV2ResChoicesItemMessage message;

    @JsonProperty("finish_reason")
    private String finishReason;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatCompletionsV2ResChoicesItem() {}

    /**
     * 助手消息
     */
    @JsonProperty("message")
    public ChatCompletionsV2ResChoicesItemMessage message() {
      return message;
    }

    /**
     * 完成原因，例如 stop
     */
    @JsonProperty("finish_reason")
    public String finishReason() {
      return finishReason;
    }

    /**
     * 选项索引
     */
    @JsonProperty("index")
    public Double index() {
      return index;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }
}
