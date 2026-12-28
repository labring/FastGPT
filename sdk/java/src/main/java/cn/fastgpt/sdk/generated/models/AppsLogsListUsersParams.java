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
 * AppsLogsListUsersParams represents request parameters for {@code apps.logs.listUsers} (POST /core/app/logs/getUsers).
 */
public final class AppsLogsListUsersParams {
  @JsonProperty("offset")
  private final JsonField<Long> offset;

  @JsonProperty("pageSize")
  private final JsonField<Long> pageSize;

  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("dateStart")
  private final String dateStart;

  @JsonProperty("dateEnd")
  private final String dateEnd;

  @JsonProperty("searchKey")
  private final JsonField<String> searchKey;

  @JsonProperty("sources")
  private final JsonField<List<String>> sources;

  @JsonProperty("pageNum")
  private final JsonField<Long> pageNum;

  private AppsLogsListUsersParams(Builder builder) {
    this.offset = builder.offset;
    this.pageSize = builder.pageSize;
    this.appId = builder.appId;
    this.dateStart = Objects.requireNonNull(builder.dateStart, "dateStart must not be null");
    this.dateEnd = Objects.requireNonNull(builder.dateEnd, "dateEnd must not be null");
    this.searchKey = builder.searchKey;
    this.sources = builder.sources;
    this.pageNum = builder.pageNum;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.offset = this.offset;
    b.pageSize = this.pageSize;
    b.appId = this.appId;
    b.dateStart = this.dateStart;
    b.dateEnd = this.dateEnd;
    b.searchKey = this.searchKey;
    b.sources = this.sources;
    b.pageNum = this.pageNum;
    return b;
  }

  /**
   * 偏移量，从 0 开始
   */
  @JsonProperty("offset")
  public JsonField<Long> offset() {
    return offset;
  }

  /**
   * 每页条数，默认 20，最大 500，超出自动按 500 处理
   */
  @JsonProperty("pageSize")
  public JsonField<Long> pageSize() {
    return pageSize;
  }

  /**
   * 应用 ID，需具备日志查看权限，不支持应用 API Key
   */
  @JsonProperty("appId")
  public JsonField<String> appId() {
    return appId;
  }

  /**
   * 开始时间
   */
  @JsonProperty("dateStart")
  public String dateStart() {
    return dateStart;
  }

  /**
   * 结束时间
   */
  @JsonProperty("dateEnd")
  public String dateEnd() {
    return dateEnd;
  }

  /**
   * 搜索用户名
   */
  @JsonProperty("searchKey")
  public JsonField<String> searchKey() {
    return searchKey;
  }

  /**
   * 来源筛选
   */
  @JsonProperty("sources")
  public JsonField<List<String>> sources() {
    return sources;
  }

  /**
   * 页码，从 1 开始；传入 offset 时忽略
   */
  @JsonProperty("pageNum")
  public JsonField<Long> pageNum() {
    return pageNum;
  }

  public static final class Builder {
    private JsonField<Long> offset = JsonField.ofMissing();
    private JsonField<Long> pageSize = JsonField.ofMissing();
    private JsonField<String> appId = JsonField.ofMissing();
    private String dateStart;
    private String dateEnd;
    private JsonField<String> searchKey = JsonField.ofMissing();
    private JsonField<List<String>> sources = JsonField.ofMissing();
    private JsonField<Long> pageNum = JsonField.ofMissing();

    private Builder() {}

    /**
     * 偏移量，从 0 开始
     */
    public Builder offset(Long value) {
      this.offset = JsonField.ofNullable(value);
      return this;
    }

    public Builder offset(int value) {
      this.offset = JsonField.of(Long.valueOf(value));
      return this;
    }

    public Builder offsetField(JsonField<Long> field) {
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
     * 每页条数，默认 20，最大 500，超出自动按 500 处理
     */
    public Builder pageSize(Long value) {
      this.pageSize = JsonField.ofNullable(value);
      return this;
    }

    public Builder pageSize(int value) {
      this.pageSize = JsonField.of(Long.valueOf(value));
      return this;
    }

    public Builder pageSizeField(JsonField<Long> field) {
      this.pageSize = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder pageSizeNull() {
      this.pageSize = JsonField.ofNull();
      return this;
    }

    public Builder omitPageSize() {
      this.pageSize = JsonField.ofMissing();
      return this;
    }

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
     * 开始时间
     */
    public Builder dateStart(String value) {
      this.dateStart = value;
      return this;
    }

    /**
     * 结束时间
     */
    public Builder dateEnd(String value) {
      this.dateEnd = value;
      return this;
    }

    /**
     * 搜索用户名
     */
    public Builder searchKey(String value) {
      this.searchKey = JsonField.ofNullable(value);
      return this;
    }

    public Builder searchKeyField(JsonField<String> field) {
      this.searchKey = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder searchKeyNull() {
      this.searchKey = JsonField.ofNull();
      return this;
    }

    public Builder omitSearchKey() {
      this.searchKey = JsonField.ofMissing();
      return this;
    }

    /**
     * 来源筛选
     */
    public Builder sources(List<String> value) {
      this.sources = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder sourcesField(JsonField<List<String>> field) {
      this.sources = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder sourcesNull() {
      this.sources = JsonField.ofNull();
      return this;
    }

    public Builder omitSources() {
      this.sources = JsonField.ofMissing();
      return this;
    }

    /**
     * 页码，从 1 开始；传入 offset 时忽略
     */
    public Builder pageNum(Long value) {
      this.pageNum = JsonField.ofNullable(value);
      return this;
    }

    public Builder pageNum(int value) {
      this.pageNum = JsonField.of(Long.valueOf(value));
      return this;
    }

    public Builder pageNumField(JsonField<Long> field) {
      this.pageNum = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder pageNumNull() {
      this.pageNum = JsonField.ofNull();
      return this;
    }

    public Builder omitPageNum() {
      this.pageNum = JsonField.ofMissing();
      return this;
    }

    public AppsLogsListUsersParams build() {
      return new AppsLogsListUsersParams(this);
    }
  }
}
