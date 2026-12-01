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
 * ChatHistoriesListRes represents the response payload for {@code chat.histories.list} (POST /core/chat/history/getHistories).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ChatHistoriesListRes {
  @JsonProperty("total")
  private Double total;

  @JsonProperty("list")
  private List<ChatHistoriesListResListItem> list;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ChatHistoriesListRes() {}

  @JsonProperty("total")
  public Double total() {
    return total;
  }

  @JsonProperty("list")
  public List<ChatHistoriesListResListItem> list() {
    return list;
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
   * ChatHistoriesListResListItem WorkflowBuilder variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatHistoriesListResListItemWorkflowBuilder {
    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("customTitle")
    private String customTitle;

    @JsonProperty("title")
    private String title;

    @JsonProperty("top")
    private Boolean top;

    @JsonProperty("chatGenerateStatus")
    private Long chatGenerateStatus;

    @JsonProperty("hasBeenRead")
    private Boolean hasBeenRead;

    @JsonProperty("appId")
    private String appId;

    @JsonProperty("sourceType")
    private String sourceType;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatHistoriesListResListItemWorkflowBuilder() {}

    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
    }

    @JsonProperty("customTitle")
    public String customTitle() {
      return customTitle;
    }

    @JsonProperty("title")
    public String title() {
      return title;
    }

    @JsonProperty("top")
    public Boolean top() {
      return top;
    }

    /**
     * 由 Redis 生成租约计算的运行状态：0=generating（生成中），1=done（空闲）
     * Allowed values: 0, 1.
     */
    @JsonProperty("chatGenerateStatus")
    public Long chatGenerateStatus() {
      return chatGenerateStatus;
    }

    @JsonProperty("hasBeenRead")
    public Boolean hasBeenRead() {
      return hasBeenRead;
    }

    /**
     * 应用 ID，仅工作流辅助生成会话返回
     */
    @JsonProperty("appId")
    public String appId() {
      return appId;
    }

    /**
     * 工作流辅助生成会话资源类型
     * Fixed value: "workflowBuilder".
     */
    @JsonProperty("sourceType")
    public String sourceType() {
      return sourceType;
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
   * ChatHistoriesListResListItem ChatAgentHelper variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatHistoriesListResListItemChatAgentHelper {
    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("customTitle")
    private String customTitle;

    @JsonProperty("title")
    private String title;

    @JsonProperty("top")
    private Boolean top;

    @JsonProperty("chatGenerateStatus")
    private Long chatGenerateStatus;

    @JsonProperty("hasBeenRead")
    private Boolean hasBeenRead;

    @JsonProperty("appId")
    private String appId;

    @JsonProperty("sourceType")
    private String sourceType;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatHistoriesListResListItemChatAgentHelper() {}

    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
    }

    @JsonProperty("customTitle")
    public String customTitle() {
      return customTitle;
    }

    @JsonProperty("title")
    public String title() {
      return title;
    }

    @JsonProperty("top")
    public Boolean top() {
      return top;
    }

    /**
     * 由 Redis 生成租约计算的运行状态：0=generating（生成中），1=done（空闲）
     * Allowed values: 0, 1.
     */
    @JsonProperty("chatGenerateStatus")
    public Long chatGenerateStatus() {
      return chatGenerateStatus;
    }

    @JsonProperty("hasBeenRead")
    public Boolean hasBeenRead() {
      return hasBeenRead;
    }

    /**
     * 应用 ID，仅 ChatAgentHelper 会话返回
     */
    @JsonProperty("appId")
    public String appId() {
      return appId;
    }

    /**
     * ChatAgentHelper 会话资源类型
     * Fixed value: "chatAgentHelper".
     */
    @JsonProperty("sourceType")
    public String sourceType() {
      return sourceType;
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
   * ChatHistoriesListResListItem Variant3 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatHistoriesListResListItemVariant3 {
    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("customTitle")
    private String customTitle;

    @JsonProperty("title")
    private String title;

    @JsonProperty("top")
    private Boolean top;

    @JsonProperty("chatGenerateStatus")
    private Long chatGenerateStatus;

    @JsonProperty("hasBeenRead")
    private Boolean hasBeenRead;

    @JsonProperty("appId")
    private String appId;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatHistoriesListResListItemVariant3() {}

    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
    }

    @JsonProperty("customTitle")
    public String customTitle() {
      return customTitle;
    }

    @JsonProperty("title")
    public String title() {
      return title;
    }

    @JsonProperty("top")
    public Boolean top() {
      return top;
    }

    /**
     * 由 Redis 生成租约计算的运行状态：0=generating（生成中），1=done（空闲）
     * Allowed values: 0, 1.
     */
    @JsonProperty("chatGenerateStatus")
    public Long chatGenerateStatus() {
      return chatGenerateStatus;
    }

    @JsonProperty("hasBeenRead")
    public Boolean hasBeenRead() {
      return hasBeenRead;
    }

    /**
     * 应用 ID，仅 App 会话返回
     */
    @JsonProperty("appId")
    public String appId() {
      return appId;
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
   * ChatHistoriesListResListItem Variant4 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatHistoriesListResListItemVariant4 {
    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("customTitle")
    private String customTitle;

    @JsonProperty("title")
    private String title;

    @JsonProperty("top")
    private Boolean top;

    @JsonProperty("chatGenerateStatus")
    private Long chatGenerateStatus;

    @JsonProperty("hasBeenRead")
    private Boolean hasBeenRead;

    @JsonProperty("skillId")
    private String skillId;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatHistoriesListResListItemVariant4() {}

    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
    }

    @JsonProperty("customTitle")
    public String customTitle() {
      return customTitle;
    }

    @JsonProperty("title")
    public String title() {
      return title;
    }

    @JsonProperty("top")
    public Boolean top() {
      return top;
    }

    /**
     * 由 Redis 生成租约计算的运行状态：0=generating（生成中），1=done（空闲）
     * Allowed values: 0, 1.
     */
    @JsonProperty("chatGenerateStatus")
    public Long chatGenerateStatus() {
      return chatGenerateStatus;
    }

    @JsonProperty("hasBeenRead")
    public Boolean hasBeenRead() {
      return hasBeenRead;
    }

    /**
     * Skill Edit 调试 ID，仅 Skill Edit 会话返回
     */
    @JsonProperty("skillId")
    public String skillId() {
      return skillId;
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

  public static final class ChatHistoriesListResListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatHistoriesListResListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatHistoriesListResListItem fromJson(JsonNode rawJson) {
      return new ChatHistoriesListResListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isWorkflowBuilder() {
      return rawJson != null && rawJson.isObject() && "workflowBuilder".equals(rawJson.path("sourceType").asText("")) && rawJson.has("appId") && rawJson.has("sourceType");
    }

    public Optional<ChatHistoriesListResListItemWorkflowBuilder> asWorkflowBuilder() {
      if (!isWorkflowBuilder()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatHistoriesListResListItemWorkflowBuilder.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isChatAgentHelper() {
      return rawJson != null && rawJson.isObject() && "chatAgentHelper".equals(rawJson.path("sourceType").asText("")) && rawJson.has("appId") && rawJson.has("sourceType");
    }

    public Optional<ChatHistoriesListResListItemChatAgentHelper> asChatAgentHelper() {
      if (!isChatAgentHelper()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatHistoriesListResListItemChatAgentHelper.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant3() {
      return rawJson != null && rawJson.isObject() && !("workflowBuilder".equals(rawJson.path("sourceType").asText(""))) && !("chatAgentHelper".equals(rawJson.path("sourceType").asText(""))) && rawJson.has("appId");
    }

    public Optional<ChatHistoriesListResListItemVariant3> asVariant3() {
      if (!isVariant3()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatHistoriesListResListItemVariant3.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant4() {
      return rawJson != null && rawJson.isObject() && !("workflowBuilder".equals(rawJson.path("sourceType").asText(""))) && !("chatAgentHelper".equals(rawJson.path("sourceType").asText(""))) && rawJson.has("skillId");
    }

    public Optional<ChatHistoriesListResListItemVariant4> asVariant4() {
      if (!isVariant4()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatHistoriesListResListItemVariant4.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }
}
