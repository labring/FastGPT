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
 * ChatHistoriesListParams represents request parameters for {@code chat.histories.list} (POST /core/chat/history/getHistories).
 */
public final class ChatHistoriesListParams {
  @JsonProperty("offset")
  private final JsonField<Long> offset;

  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("pageSize")
  private final JsonField<Long> pageSize;

  @JsonProperty("source")
  private final JsonField<String> source;

  @JsonProperty("startCreateTime")
  private final JsonField<String> startCreateTime;

  @JsonProperty("endCreateTime")
  private final JsonField<String> endCreateTime;

  @JsonProperty("startUpdateTime")
  private final JsonField<String> startUpdateTime;

  @JsonProperty("endUpdateTime")
  private final JsonField<String> endUpdateTime;

  @JsonProperty("pageNum")
  private final JsonField<Long> pageNum;

  @JsonProperty("customUid")
  private final JsonField<String> customUid;

  @JsonProperty("authProxy")
  private final JsonField<AuthProxy> authProxy;

  private ChatHistoriesListParams(Builder builder) {
    this.offset = builder.offset;
    this.appId = builder.appId;
    this.pageSize = builder.pageSize;
    this.source = builder.source;
    this.startCreateTime = builder.startCreateTime;
    this.endCreateTime = builder.endCreateTime;
    this.startUpdateTime = builder.startUpdateTime;
    this.endUpdateTime = builder.endUpdateTime;
    this.pageNum = builder.pageNum;
    this.customUid = builder.customUid;
    this.authProxy = builder.authProxy;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.offset = this.offset;
    b.appId = this.appId;
    b.pageSize = this.pageSize;
    b.source = this.source;
    b.startCreateTime = this.startCreateTime;
    b.endCreateTime = this.endCreateTime;
    b.startUpdateTime = this.startUpdateTime;
    b.endUpdateTime = this.endUpdateTime;
    b.pageNum = this.pageNum;
    b.customUid = this.customUid;
    b.authProxy = this.authProxy;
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
   * 应用 ID，使用接口允许的请求头凭证鉴权。
   */
  @JsonProperty("appId")
  public JsonField<String> appId() {
    return appId;
  }

  /**
   * 每页条数，默认 20，最大 500，超出自动按 500 处理
   */
  @JsonProperty("pageSize")
  public JsonField<Long> pageSize() {
    return pageSize;
  }

  /**
   * 对话来源筛选；应用 API Key 固定查询 API 来源，无需传入
   * Allowed values: "test", "online", "share", "api", "cronJob", "feishu", "official_account", "wecom", "wechat", "mcp", "mcp_publish", "dingtalk", "unknown".
   */
  @JsonProperty("source")
  public JsonField<String> source() {
    return source;
  }

  /**
   * 创建时间开始
   */
  @JsonProperty("startCreateTime")
  public JsonField<String> startCreateTime() {
    return startCreateTime;
  }

  /**
   * 创建时间结束
   */
  @JsonProperty("endCreateTime")
  public JsonField<String> endCreateTime() {
    return endCreateTime;
  }

  /**
   * 更新时间开始
   */
  @JsonProperty("startUpdateTime")
  public JsonField<String> startUpdateTime() {
    return startUpdateTime;
  }

  /**
   * 更新时间结束
   */
  @JsonProperty("endUpdateTime")
  public JsonField<String> endUpdateTime() {
    return endUpdateTime;
  }

  /**
   * 页码，从 1 开始；传入 offset 时忽略
   */
  @JsonProperty("pageNum")
  public JsonField<Long> pageNum() {
    return pageNum;
  }

  /**
   * 仅普通应用的 API Key 调用支持。精确匹配对话的外部使用者 ID（outLinkUid），不匹配 tmbId；省略时保留原访问范围，传入时限制读取、修改及删除。最长 1024 字符，不接受空字符串或 null，不改变鉴权成员。
   */
  @JsonProperty("customUid")
  public JsonField<String> customUid() {
    return customUid;
  }

  @JsonProperty("authProxy")
  public JsonField<AuthProxy> authProxy() {
    return authProxy;
  }

  public static final class Builder {
    private JsonField<Long> offset = JsonField.ofMissing();
    private JsonField<String> appId = JsonField.ofMissing();
    private JsonField<Long> pageSize = JsonField.ofMissing();
    private JsonField<String> source = JsonField.ofMissing();
    private JsonField<String> startCreateTime = JsonField.ofMissing();
    private JsonField<String> endCreateTime = JsonField.ofMissing();
    private JsonField<String> startUpdateTime = JsonField.ofMissing();
    private JsonField<String> endUpdateTime = JsonField.ofMissing();
    private JsonField<Long> pageNum = JsonField.ofMissing();
    private JsonField<String> customUid = JsonField.ofMissing();
    private JsonField<AuthProxy> authProxy = JsonField.ofMissing();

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
     * 应用 ID，使用接口允许的请求头凭证鉴权。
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
     * 对话来源筛选；应用 API Key 固定查询 API 来源，无需传入
     * Allowed values: "test", "online", "share", "api", "cronJob", "feishu", "official_account", "wecom", "wechat", "mcp", "mcp_publish", "dingtalk", "unknown".
     */
    public Builder source(String value) {
      this.source = JsonField.ofNullable(value);
      return this;
    }

    public Builder sourceField(JsonField<String> field) {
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
     * 创建时间开始
     */
    public Builder startCreateTime(String value) {
      this.startCreateTime = JsonField.ofNullable(value);
      return this;
    }

    public Builder startCreateTimeField(JsonField<String> field) {
      this.startCreateTime = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder startCreateTimeNull() {
      this.startCreateTime = JsonField.ofNull();
      return this;
    }

    public Builder omitStartCreateTime() {
      this.startCreateTime = JsonField.ofMissing();
      return this;
    }

    /**
     * 创建时间结束
     */
    public Builder endCreateTime(String value) {
      this.endCreateTime = JsonField.ofNullable(value);
      return this;
    }

    public Builder endCreateTimeField(JsonField<String> field) {
      this.endCreateTime = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder endCreateTimeNull() {
      this.endCreateTime = JsonField.ofNull();
      return this;
    }

    public Builder omitEndCreateTime() {
      this.endCreateTime = JsonField.ofMissing();
      return this;
    }

    /**
     * 更新时间开始
     */
    public Builder startUpdateTime(String value) {
      this.startUpdateTime = JsonField.ofNullable(value);
      return this;
    }

    public Builder startUpdateTimeField(JsonField<String> field) {
      this.startUpdateTime = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder startUpdateTimeNull() {
      this.startUpdateTime = JsonField.ofNull();
      return this;
    }

    public Builder omitStartUpdateTime() {
      this.startUpdateTime = JsonField.ofMissing();
      return this;
    }

    /**
     * 更新时间结束
     */
    public Builder endUpdateTime(String value) {
      this.endUpdateTime = JsonField.ofNullable(value);
      return this;
    }

    public Builder endUpdateTimeField(JsonField<String> field) {
      this.endUpdateTime = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder endUpdateTimeNull() {
      this.endUpdateTime = JsonField.ofNull();
      return this;
    }

    public Builder omitEndUpdateTime() {
      this.endUpdateTime = JsonField.ofMissing();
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

    /**
     * 仅普通应用的 API Key 调用支持。精确匹配对话的外部使用者 ID（outLinkUid），不匹配 tmbId；省略时保留原访问范围，传入时限制读取、修改及删除。最长 1024 字符，不接受空字符串或 null，不改变鉴权成员。
     */
    public Builder customUid(String value) {
      this.customUid = JsonField.ofNullable(value);
      return this;
    }

    public Builder customUidField(JsonField<String> field) {
      this.customUid = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder customUidNull() {
      this.customUid = JsonField.ofNull();
      return this;
    }

    public Builder omitCustomUid() {
      this.customUid = JsonField.ofMissing();
      return this;
    }

    public Builder authProxy(AuthProxy value) {
      this.authProxy = JsonField.ofNullable(value);
      return this;
    }

    public Builder authProxyField(JsonField<AuthProxy> field) {
      this.authProxy = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder authProxyNull() {
      this.authProxy = JsonField.ofNull();
      return this;
    }

    public Builder omitAuthProxy() {
      this.authProxy = JsonField.ofMissing();
      return this;
    }

    public ChatHistoriesListParams build() {
      return new ChatHistoriesListParams(this);
    }
  }
}
