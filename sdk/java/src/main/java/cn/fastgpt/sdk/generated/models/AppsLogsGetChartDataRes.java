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
 * AppsLogsGetChartDataRes represents the response payload for {@code apps.logs.getChartData} (POST /proApi/core/app/logs/getChartData).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class AppsLogsGetChartDataRes {
  @JsonProperty("userData")
  private List<AppsLogsGetChartDataResUserDataItem> userData;

  @JsonProperty("chatData")
  private List<AppsLogsGetChartDataResChatDataItem> chatData;

  @JsonProperty("appData")
  private List<AppsLogsGetChartDataResAppDataItem> appData;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private AppsLogsGetChartDataRes() {}

  /**
   * 用户统计数据
   */
  @JsonProperty("userData")
  public List<AppsLogsGetChartDataResUserDataItem> userData() {
    return userData;
  }

  /**
   * 对话统计数据
   */
  @JsonProperty("chatData")
  public List<AppsLogsGetChartDataResChatDataItem> chatData() {
    return chatData;
  }

  /**
   * 应用统计数据
   */
  @JsonProperty("appData")
  public List<AppsLogsGetChartDataResAppDataItem> appData() {
    return appData;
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
   * 当前时间桶内的用户统计汇总
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class AppsLogsGetChartDataResUserDataItemSummary {
    @JsonProperty("userCount")
    private Double userCount;

    @JsonProperty("newUserCount")
    private Double newUserCount;

    @JsonProperty("retentionUserCount")
    private Double retentionUserCount;

    @JsonProperty("points")
    private Double points;

    @JsonProperty("inputTokens")
    private Double inputTokens;

    @JsonProperty("outputTokens")
    private Double outputTokens;

    @JsonProperty("sourceCountMap")
    private Map<String, Double> sourceCountMap;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsGetChartDataResUserDataItemSummary() {}

    /**
     * 用户总数
     */
    @JsonProperty("userCount")
    public Double userCount() {
      return userCount;
    }

    /**
     * 新用户数
     */
    @JsonProperty("newUserCount")
    public Double newUserCount() {
      return newUserCount;
    }

    /**
     * 留存用户数
     */
    @JsonProperty("retentionUserCount")
    public Double retentionUserCount() {
      return retentionUserCount;
    }

    /**
     * 积分消耗
     */
    @JsonProperty("points")
    public Double points() {
      return points;
    }

    /**
     * 输入 Token 消耗
     */
    @JsonProperty("inputTokens")
    public Double inputTokens() {
      return inputTokens;
    }

    /**
     * 输出 Token 消耗
     */
    @JsonProperty("outputTokens")
    public Double outputTokens() {
      return outputTokens;
    }

    /**
     * 各来源用户数量
     */
    @JsonProperty("sourceCountMap")
    public Map<String, Double> sourceCountMap() {
      return sourceCountMap;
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
  public static final class AppsLogsGetChartDataResUserDataItem {
    @JsonProperty("timestamp")
    private Double timestamp;

    @JsonProperty("summary")
    private AppsLogsGetChartDataResUserDataItemSummary summary;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsGetChartDataResUserDataItem() {}

    /**
     * 时间戳
     */
    @JsonProperty("timestamp")
    public Double timestamp() {
      return timestamp;
    }

    /**
     * 当前时间桶内的用户统计汇总
     */
    @JsonProperty("summary")
    public AppsLogsGetChartDataResUserDataItemSummary summary() {
      return summary;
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
   * 当前时间桶内的对话统计汇总
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class AppsLogsGetChartDataResChatDataItemSummary {
    @JsonProperty("chatItemCount")
    private Double chatItemCount;

    @JsonProperty("chatCount")
    private Double chatCount;

    @JsonProperty("errorCount")
    private Double errorCount;

    @JsonProperty("points")
    private Double points;

    @JsonProperty("inputTokens")
    private Double inputTokens;

    @JsonProperty("outputTokens")
    private Double outputTokens;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsGetChartDataResChatDataItemSummary() {}

    /**
     * 消息总数
     */
    @JsonProperty("chatItemCount")
    public Double chatItemCount() {
      return chatItemCount;
    }

    /**
     * 对话会话总数
     */
    @JsonProperty("chatCount")
    public Double chatCount() {
      return chatCount;
    }

    /**
     * 报错消息数量
     */
    @JsonProperty("errorCount")
    public Double errorCount() {
      return errorCount;
    }

    /**
     * 积分消耗
     */
    @JsonProperty("points")
    public Double points() {
      return points;
    }

    /**
     * 输入 Token 消耗
     */
    @JsonProperty("inputTokens")
    public Double inputTokens() {
      return inputTokens;
    }

    /**
     * 输出 Token 消耗
     */
    @JsonProperty("outputTokens")
    public Double outputTokens() {
      return outputTokens;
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
  public static final class AppsLogsGetChartDataResChatDataItem {
    @JsonProperty("timestamp")
    private Double timestamp;

    @JsonProperty("summary")
    private AppsLogsGetChartDataResChatDataItemSummary summary;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsGetChartDataResChatDataItem() {}

    /**
     * 时间戳
     */
    @JsonProperty("timestamp")
    public Double timestamp() {
      return timestamp;
    }

    /**
     * 当前时间桶内的对话统计汇总
     */
    @JsonProperty("summary")
    public AppsLogsGetChartDataResChatDataItemSummary summary() {
      return summary;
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
   * 当前时间桶内的应用效果统计汇总
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class AppsLogsGetChartDataResAppDataItemSummary {
    @JsonProperty("goodFeedBackCount")
    private Double goodFeedBackCount;

    @JsonProperty("badFeedBackCount")
    private Double badFeedBackCount;

    @JsonProperty("chatCount")
    private Double chatCount;

    @JsonProperty("totalResponseTime")
    private Double totalResponseTime;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsGetChartDataResAppDataItemSummary() {}

    /**
     * 好评反馈数量
     */
    @JsonProperty("goodFeedBackCount")
    public Double goodFeedBackCount() {
      return goodFeedBackCount;
    }

    /**
     * 差评反馈数量
     */
    @JsonProperty("badFeedBackCount")
    public Double badFeedBackCount() {
      return badFeedBackCount;
    }

    /**
     * 对话数量
     */
    @JsonProperty("chatCount")
    public Double chatCount() {
      return chatCount;
    }

    /**
     * 总响应时间(毫秒)
     */
    @JsonProperty("totalResponseTime")
    public Double totalResponseTime() {
      return totalResponseTime;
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
  public static final class AppsLogsGetChartDataResAppDataItem {
    @JsonProperty("timestamp")
    private Double timestamp;

    @JsonProperty("summary")
    private AppsLogsGetChartDataResAppDataItemSummary summary;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsGetChartDataResAppDataItem() {}

    /**
     * 时间戳
     */
    @JsonProperty("timestamp")
    public Double timestamp() {
      return timestamp;
    }

    /**
     * 当前时间桶内的应用效果统计汇总
     */
    @JsonProperty("summary")
    public AppsLogsGetChartDataResAppDataItemSummary summary() {
      return summary;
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
