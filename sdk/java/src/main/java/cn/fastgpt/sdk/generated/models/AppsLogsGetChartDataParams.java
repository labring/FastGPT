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
 * AppsLogsGetChartDataParams represents request parameters for {@code apps.logs.getChartData} (POST /proApi/core/app/logs/getChartData).
 */
public final class AppsLogsGetChartDataParams {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("dateStart")
  private final String dateStart;

  @JsonProperty("dateEnd")
  private final String dateEnd;

  @JsonProperty("source")
  private final JsonField<List<String>> source;

  @JsonProperty("offset")
  private final JsonField<Double> offset;

  @JsonProperty("userTimespan")
  private final String userTimespan;

  @JsonProperty("chatTimespan")
  private final String chatTimespan;

  @JsonProperty("appTimespan")
  private final String appTimespan;

  private AppsLogsGetChartDataParams(Builder builder) {
    this.appId = builder.appId;
    this.dateStart = Objects.requireNonNull(builder.dateStart, "dateStart must not be null");
    this.dateEnd = Objects.requireNonNull(builder.dateEnd, "dateEnd must not be null");
    this.source = builder.source;
    this.offset = builder.offset;
    this.userTimespan = Objects.requireNonNull(builder.userTimespan, "userTimespan must not be null");
    this.chatTimespan = Objects.requireNonNull(builder.chatTimespan, "chatTimespan must not be null");
    this.appTimespan = Objects.requireNonNull(builder.appTimespan, "appTimespan must not be null");
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.appId = this.appId;
    b.dateStart = this.dateStart;
    b.dateEnd = this.dateEnd;
    b.source = this.source;
    b.offset = this.offset;
    b.userTimespan = this.userTimespan;
    b.chatTimespan = this.chatTimespan;
    b.appTimespan = this.appTimespan;
    return b;
  }

  /**
   * 应用 ID，需具备日志查看权限，不支持应用 API Key
   */
  @JsonProperty("appId")
  public JsonField<String> appId() {
    return appId;
  }

  /**
   * 开始时间（包含），ISO 字符串保留时区偏移及毫秒；统计使用该固定偏移，未带偏移时按服务器时区，Z 为 UTC
   */
  @JsonProperty("dateStart")
  public String dateStart() {
    return dateStart;
  }

  /**
   * 结束时间（包含），未带偏移时按服务器时区；保持客户端选择的边界，不额外扩展日期
   */
  @JsonProperty("dateEnd")
  public String dateEnd() {
    return dateEnd;
  }

  /**
   * 对话来源筛选；省略表示全部来源，空数组表示无匹配
   */
  @JsonProperty("source")
  public JsonField<List<String>> source() {
    return source;
  }

  /**
   * 用户留存偏移量，单位随 userTimespan 变化；未传时默认 1；仅统计所选时间范围内的后续活跃
   */
  @JsonProperty("offset")
  public JsonField<Double> offset() {
    return offset;
  }

  /**
   * 用户数据时间跨度
   * Allowed values: "day", "week", "month", "quarter".
   */
  @JsonProperty("userTimespan")
  public String userTimespan() {
    return userTimespan;
  }

  /**
   * 对话数据时间跨度
   * Allowed values: "day", "week", "month", "quarter".
   */
  @JsonProperty("chatTimespan")
  public String chatTimespan() {
    return chatTimespan;
  }

  /**
   * 应用数据时间跨度
   * Allowed values: "day", "week", "month", "quarter".
   */
  @JsonProperty("appTimespan")
  public String appTimespan() {
    return appTimespan;
  }

  public static final class Builder {
    private JsonField<String> appId = JsonField.ofMissing();
    private String dateStart;
    private String dateEnd;
    private JsonField<List<String>> source = JsonField.ofMissing();
    private JsonField<Double> offset = JsonField.ofMissing();
    private String userTimespan;
    private String chatTimespan;
    private String appTimespan;

    private Builder() {}

    /**
     * 应用 ID，需具备日志查看权限，不支持应用 API Key
     */
    public Builder appId(String value) {
      this.appId = JsonField.ofNullable(value);
      return this;
    }

    public Builder appIdField(JsonField<String> field) {
      this.appId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder appIdNull() {
      this.appId = JsonField.ofNull();
      return this;
    }

    public Builder omitAppId() {
      this.appId = JsonField.ofMissing();
      return this;
    }

    /**
     * 开始时间（包含），ISO 字符串保留时区偏移及毫秒；统计使用该固定偏移，未带偏移时按服务器时区，Z 为 UTC
     */
    public Builder dateStart(String value) {
      this.dateStart = value;
      return this;
    }

    /**
     * 结束时间（包含），未带偏移时按服务器时区；保持客户端选择的边界，不额外扩展日期
     */
    public Builder dateEnd(String value) {
      this.dateEnd = value;
      return this;
    }

    /**
     * 对话来源筛选；省略表示全部来源，空数组表示无匹配
     */
    public Builder source(List<String> value) {
      this.source = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder sourceField(JsonField<List<String>> field) {
      this.source = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder sourceNull() {
      this.source = JsonField.ofNull();
      return this;
    }

    public Builder omitSource() {
      this.source = JsonField.ofMissing();
      return this;
    }

    /**
     * 用户留存偏移量，单位随 userTimespan 变化；未传时默认 1；仅统计所选时间范围内的后续活跃
     */
    public Builder offset(Double value) {
      this.offset = JsonField.ofNullable(value);
      return this;
    }

    public Builder offsetField(JsonField<Double> field) {
      this.offset = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder offsetNull() {
      this.offset = JsonField.ofNull();
      return this;
    }

    public Builder omitOffset() {
      this.offset = JsonField.ofMissing();
      return this;
    }

    /**
     * 用户数据时间跨度
     * Allowed values: "day", "week", "month", "quarter".
     */
    public Builder userTimespan(String value) {
      this.userTimespan = value;
      return this;
    }

    /**
     * 对话数据时间跨度
     * Allowed values: "day", "week", "month", "quarter".
     */
    public Builder chatTimespan(String value) {
      this.chatTimespan = value;
      return this;
    }

    /**
     * 应用数据时间跨度
     * Allowed values: "day", "week", "month", "quarter".
     */
    public Builder appTimespan(String value) {
      this.appTimespan = value;
      return this;
    }

    public AppsLogsGetChartDataParams build() {
      return new AppsLogsGetChartDataParams(this);
    }
  }
}
