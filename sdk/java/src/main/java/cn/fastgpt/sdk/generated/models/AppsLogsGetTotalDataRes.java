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
 * AppsLogsGetTotalDataRes represents the response payload for {@code apps.logs.getTotalData} (GET /proApi/core/app/logs/getTotalData).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class AppsLogsGetTotalDataRes {
  @JsonProperty("totalUsers")
  private Double totalUsers;

  @JsonProperty("totalChats")
  private Double totalChats;

  @JsonProperty("totalPoints")
  private Double totalPoints;

  @JsonProperty("totalInputTokens")
  private Double totalInputTokens;

  @JsonProperty("totalOutputTokens")
  private Double totalOutputTokens;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private AppsLogsGetTotalDataRes() {}

  /**
   * 总用户数
   */
  @JsonProperty("totalUsers")
  public Double totalUsers() {
    return totalUsers;
  }

  /**
   * 总对话数
   */
  @JsonProperty("totalChats")
  public Double totalChats() {
    return totalChats;
  }

  /**
   * 总积分消耗
   */
  @JsonProperty("totalPoints")
  public Double totalPoints() {
    return totalPoints;
  }

  /**
   * 总输入 Token 消耗
   */
  @JsonProperty("totalInputTokens")
  public Double totalInputTokens() {
    return totalInputTokens;
  }

  /**
   * 总输出 Token 消耗
   */
  @JsonProperty("totalOutputTokens")
  public Double totalOutputTokens() {
    return totalOutputTokens;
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
