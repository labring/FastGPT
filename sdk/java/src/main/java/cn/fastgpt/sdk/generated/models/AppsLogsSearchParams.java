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
 * AppsLogsSearchParams represents request parameters for {@code apps.logs.search} (POST /core/app/logs/search).
 */
public final class AppsLogsSearchParams {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("feedbackType")
  private final JsonField<String> feedbackType;

  @JsonProperty("unreadOnly")
  private final JsonField<Boolean> unreadOnly;

  @JsonProperty("errorFilter")
  private final JsonField<String> errorFilter;

  @JsonProperty("dateStart")
  private final String dateStart;

  @JsonProperty("dateEnd")
  private final String dateEnd;

  @JsonProperty("sources")
  private final JsonField<List<String>> sources;

  @JsonProperty("tmbIds")
  private final JsonField<List<String>> tmbIds;

  @JsonProperty("outLinkUids")
  private final JsonField<List<String>> outLinkUids;

  @JsonProperty("chatSearch")
  private final JsonField<String> chatSearch;

  @JsonProperty("chatId")
  private final JsonField<String> chatId;

  @JsonProperty("searchType")
  private final JsonField<String> searchType;

  @JsonProperty("cursor")
  private final JsonField<AppsLogsSearchParamsCursor> cursor;

  private AppsLogsSearchParams(Builder builder) {
    this.appId = builder.appId;
    this.feedbackType = builder.feedbackType;
    this.unreadOnly = builder.unreadOnly;
    this.errorFilter = builder.errorFilter;
    this.dateStart = Objects.requireNonNull(builder.dateStart, "dateStart must not be null");
    this.dateEnd = Objects.requireNonNull(builder.dateEnd, "dateEnd must not be null");
    this.sources = builder.sources;
    this.tmbIds = builder.tmbIds;
    this.outLinkUids = builder.outLinkUids;
    this.chatSearch = builder.chatSearch;
    this.chatId = builder.chatId;
    this.searchType = builder.searchType;
    this.cursor = builder.cursor;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.appId = this.appId;
    b.feedbackType = this.feedbackType;
    b.unreadOnly = this.unreadOnly;
    b.errorFilter = this.errorFilter;
    b.dateStart = this.dateStart;
    b.dateEnd = this.dateEnd;
    b.sources = this.sources;
    b.tmbIds = this.tmbIds;
    b.outLinkUids = this.outLinkUids;
    b.chatSearch = this.chatSearch;
    b.chatId = this.chatId;
    b.searchType = this.searchType;
    b.cursor = this.cursor;
    return b;
  }

  /**
   * 应用 ID
   */
  @JsonProperty("appId")
  public JsonField<String> appId() {
    return appId;
  }

  /**
   * 反馈类型：all-全部记录，has_feedback-包含反馈，good-包含赞，bad-包含踩
   * Allowed values: "all", "has_feedback", "good", "bad".
   */
  @JsonProperty("feedbackType")
  public JsonField<String> feedbackType() {
    return feedbackType;
  }

  /**
   * 是否仅显示未读反馈（当 feedbackType 为 all 时忽略）
   */
  @JsonProperty("unreadOnly")
  public JsonField<Boolean> unreadOnly() {
    return unreadOnly;
  }

  /**
   * 报错筛选：all-全部记录，has_error-仅看报错
   * Allowed values: "all", "has_error".
   */
  @JsonProperty("errorFilter")
  public JsonField<String> errorFilter() {
    return errorFilter;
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
   * 对话来源筛选
   */
  @JsonProperty("sources")
  public JsonField<List<String>> sources() {
    return sources;
  }

  /**
   * 团队成员 ID 列表
   */
  @JsonProperty("tmbIds")
  public JsonField<List<String>> tmbIds() {
    return tmbIds;
  }

  /**
   * 外部用户 ID 列表
   */
  @JsonProperty("outLinkUids")
  public JsonField<List<String>> outLinkUids() {
    return outLinkUids;
  }

  /**
   * 搜索关键词；与 searchType 共同指定标题搜索或会话 ID 精确匹配
   */
  @JsonProperty("chatSearch")
  public JsonField<String> chatSearch() {
    return chatSearch;
  }

  /**
   * 精确会话 ID 过滤，可与关键词搜索及其他筛选条件同时生效
   */
  @JsonProperty("chatId")
  public JsonField<String> chatId() {
    return chatId;
  }

  /**
   * 搜索类型：title 搜索标题，chatId 精确匹配会话 ID；省略时兼容旧搜索
   * Allowed values: "title", "chatId".
   */
  @JsonProperty("searchType")
  public JsonField<String> searchType() {
    return searchType;
  }

  /**
   * 上一页响应中的 nextCursor；首屏请求省略，后续请求原样传入
   */
  @JsonProperty("cursor")
  public JsonField<AppsLogsSearchParamsCursor> cursor() {
    return cursor;
  }

  public static final class Builder {
    private JsonField<String> appId = JsonField.ofMissing();
    private JsonField<String> feedbackType = JsonField.ofMissing();
    private JsonField<Boolean> unreadOnly = JsonField.ofMissing();
    private JsonField<String> errorFilter = JsonField.ofMissing();
    private String dateStart;
    private String dateEnd;
    private JsonField<List<String>> sources = JsonField.ofMissing();
    private JsonField<List<String>> tmbIds = JsonField.ofMissing();
    private JsonField<List<String>> outLinkUids = JsonField.ofMissing();
    private JsonField<String> chatSearch = JsonField.ofMissing();
    private JsonField<String> chatId = JsonField.ofMissing();
    private JsonField<String> searchType = JsonField.ofMissing();
    private JsonField<AppsLogsSearchParamsCursor> cursor = JsonField.ofMissing();

    private Builder() {}

    /**
     * 应用 ID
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
     * 反馈类型：all-全部记录，has_feedback-包含反馈，good-包含赞，bad-包含踩
     * Allowed values: "all", "has_feedback", "good", "bad".
     */
    public Builder feedbackType(String value) {
      this.feedbackType = JsonField.ofNullable(value);
      return this;
    }

    public Builder feedbackTypeField(JsonField<String> field) {
      this.feedbackType = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder feedbackTypeNull() {
      this.feedbackType = JsonField.ofNull();
      return this;
    }

    public Builder omitFeedbackType() {
      this.feedbackType = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否仅显示未读反馈（当 feedbackType 为 all 时忽略）
     */
    public Builder unreadOnly(Boolean value) {
      this.unreadOnly = JsonField.ofNullable(value);
      return this;
    }

    public Builder unreadOnlyField(JsonField<Boolean> field) {
      this.unreadOnly = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder unreadOnlyNull() {
      this.unreadOnly = JsonField.ofNull();
      return this;
    }

    public Builder omitUnreadOnly() {
      this.unreadOnly = JsonField.ofMissing();
      return this;
    }

    /**
     * 报错筛选：all-全部记录，has_error-仅看报错
     * Allowed values: "all", "has_error".
     */
    public Builder errorFilter(String value) {
      this.errorFilter = JsonField.ofNullable(value);
      return this;
    }

    public Builder errorFilterField(JsonField<String> field) {
      this.errorFilter = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder errorFilterNull() {
      this.errorFilter = JsonField.ofNull();
      return this;
    }

    public Builder omitErrorFilter() {
      this.errorFilter = JsonField.ofMissing();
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
     * 对话来源筛选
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
     * 团队成员 ID 列表
     */
    public Builder tmbIds(List<String> value) {
      this.tmbIds = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder tmbIdsField(JsonField<List<String>> field) {
      this.tmbIds = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder tmbIdsNull() {
      this.tmbIds = JsonField.ofNull();
      return this;
    }

    public Builder omitTmbIds() {
      this.tmbIds = JsonField.ofMissing();
      return this;
    }

    /**
     * 外部用户 ID 列表
     */
    public Builder outLinkUids(List<String> value) {
      this.outLinkUids = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder outLinkUidsField(JsonField<List<String>> field) {
      this.outLinkUids = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder outLinkUidsNull() {
      this.outLinkUids = JsonField.ofNull();
      return this;
    }

    public Builder omitOutLinkUids() {
      this.outLinkUids = JsonField.ofMissing();
      return this;
    }

    /**
     * 搜索关键词；与 searchType 共同指定标题搜索或会话 ID 精确匹配
     */
    public Builder chatSearch(String value) {
      this.chatSearch = JsonField.ofNullable(value);
      return this;
    }

    public Builder chatSearchField(JsonField<String> field) {
      this.chatSearch = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder chatSearchNull() {
      this.chatSearch = JsonField.ofNull();
      return this;
    }

    public Builder omitChatSearch() {
      this.chatSearch = JsonField.ofMissing();
      return this;
    }

    /**
     * 精确会话 ID 过滤，可与关键词搜索及其他筛选条件同时生效
     */
    public Builder chatId(String value) {
      this.chatId = JsonField.ofNullable(value);
      return this;
    }

    public Builder chatIdField(JsonField<String> field) {
      this.chatId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder chatIdNull() {
      this.chatId = JsonField.ofNull();
      return this;
    }

    public Builder omitChatId() {
      this.chatId = JsonField.ofMissing();
      return this;
    }

    /**
     * 搜索类型：title 搜索标题，chatId 精确匹配会话 ID；省略时兼容旧搜索
     * Allowed values: "title", "chatId".
     */
    public Builder searchType(String value) {
      this.searchType = JsonField.ofNullable(value);
      return this;
    }

    public Builder searchTypeField(JsonField<String> field) {
      this.searchType = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder searchTypeNull() {
      this.searchType = JsonField.ofNull();
      return this;
    }

    public Builder omitSearchType() {
      this.searchType = JsonField.ofMissing();
      return this;
    }

    /**
     * 上一页响应中的 nextCursor；首屏请求省略，后续请求原样传入
     */
    public Builder cursor(AppsLogsSearchParamsCursor value) {
      this.cursor = JsonField.ofNullable(value);
      return this;
    }

    public Builder cursorField(JsonField<AppsLogsSearchParamsCursor> field) {
      this.cursor = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder cursorNull() {
      this.cursor = JsonField.ofNull();
      return this;
    }

    public Builder omitCursor() {
      this.cursor = JsonField.ofMissing();
      return this;
    }

    public AppsLogsSearchParams build() {
      return new AppsLogsSearchParams(this);
    }
  }

  /**
   * 上一页响应中的 nextCursor；首屏请求省略，后续请求原样传入
   */
  public static final class AppsLogsSearchParamsCursor {
    @JsonProperty("timestamp")
    private final Long timestamp;

    @JsonProperty("id")
    private final String id;

    private AppsLogsSearchParamsCursor(Builder builder) {
      this.timestamp = Objects.requireNonNull(builder.timestamp, "timestamp must not be null");
      this.id = Objects.requireNonNull(builder.id, "id must not be null");
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.timestamp = this.timestamp;
      b.id = this.id;
      return b;
    }

    /**
     * 游标时间戳（毫秒）
     */
    @JsonProperty("timestamp")
    public Long timestamp() {
      return timestamp;
    }

    /**
     * 游标日志 ID
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    public static final class Builder {
      private Long timestamp;
      private String id;

      private Builder() {}

      /**
       * 游标时间戳（毫秒）
       */
      public Builder timestamp(Long value) {
        this.timestamp = value;
        return this;
      }

      public Builder timestamp(int value) {
        this.timestamp = Long.valueOf(value);
        return this;
      }

      /**
       * 游标日志 ID
       */
      public Builder id(String value) {
        this.id = value;
        return this;
      }

      public AppsLogsSearchParamsCursor build() {
        return new AppsLogsSearchParamsCursor(this);
      }
    }
  }
}
