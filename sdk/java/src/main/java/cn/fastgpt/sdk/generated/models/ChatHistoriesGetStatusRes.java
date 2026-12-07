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
 * ChatHistoriesGetStatusRes represents the response payload for {@code chat.histories.getStatus} (POST /core/chat/history/getHistoryStatus).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ChatHistoriesGetStatusRes {
  @JsonProperty("list")
  private List<ChatHistoriesGetStatusResListItem> list;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ChatHistoriesGetStatusRes() {}

  @JsonProperty("list")
  public List<ChatHistoriesGetStatusResListItem> list() {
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatHistoriesGetStatusResListItem {
    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("chatGenerateStatus")
    private Long chatGenerateStatus;

    @JsonProperty("hasBeenRead")
    private Boolean hasBeenRead;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatHistoriesGetStatusResListItem() {}

    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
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
