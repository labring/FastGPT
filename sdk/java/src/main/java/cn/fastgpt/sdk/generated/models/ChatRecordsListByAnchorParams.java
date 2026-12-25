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
 * ChatRecordsListByAnchorParams represents request parameters for {@code chat.records.listByAnchor} (POST /core/chat/record/getRecords_v2).
 */
public final class ChatRecordsListByAnchorParams {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("chatId")
  private final JsonField<String> chatId;

  @JsonProperty("loadCustomFeedbacks")
  private final JsonField<Boolean> loadCustomFeedbacks;

  @JsonProperty("type")
  private final JsonField<String> type;

  @JsonProperty("includeDeleted")
  private final JsonField<Boolean> includeDeleted;

  @JsonProperty("responseDetailMode")
  private final JsonField<String> responseDetailMode;

  @JsonProperty("customUid")
  private final JsonField<String> customUid;

  @JsonProperty("authProxy")
  private final JsonField<AuthProxy> authProxy;

  @JsonProperty("pageSize")
  private final JsonField<Long> pageSize;

  @JsonProperty("anchor")
  private final JsonField<Object> anchor;

  @JsonProperty("prevId")
  private final JsonField<String> prevId;

  @JsonProperty("nextId")
  private final JsonField<String> nextId;

  @JsonProperty("initialId")
  private final JsonField<String> initialId;

  private ChatRecordsListByAnchorParams(Builder builder) {
    this.appId = builder.appId;
    this.chatId = builder.chatId;
    this.loadCustomFeedbacks = builder.loadCustomFeedbacks;
    this.type = builder.type;
    this.includeDeleted = builder.includeDeleted;
    this.responseDetailMode = builder.responseDetailMode;
    this.customUid = builder.customUid;
    this.authProxy = builder.authProxy;
    this.pageSize = builder.pageSize;
    this.anchor = builder.anchor;
    this.prevId = builder.prevId;
    this.nextId = builder.nextId;
    this.initialId = builder.initialId;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.appId = this.appId;
    b.chatId = this.chatId;
    b.loadCustomFeedbacks = this.loadCustomFeedbacks;
    b.type = this.type;
    b.includeDeleted = this.includeDeleted;
    b.responseDetailMode = this.responseDetailMode;
    b.customUid = this.customUid;
    b.authProxy = this.authProxy;
    b.pageSize = this.pageSize;
    b.anchor = this.anchor;
    b.prevId = this.prevId;
    b.nextId = this.nextId;
    b.initialId = this.initialId;
    return b;
  }

  /**
   * 应用 ID，使用接口允许的请求头凭证鉴权。
   */
  @JsonProperty("appId")
  public JsonField<String> appId() {
    return appId;
  }

  /**
   * 会话 ID
   */
  @JsonProperty("chatId")
  public JsonField<String> chatId() {
    return chatId;
  }

  /**
   * 是否加载自定义反馈
   */
  @JsonProperty("loadCustomFeedbacks")
  public JsonField<Boolean> loadCustomFeedbacks() {
    return loadCustomFeedbacks;
  }

  /**
   * 获取类型，影响数据过滤规则
   * Allowed values: "normal", "outLink", "home".
   */
  @JsonProperty("type")
  public JsonField<String> type() {
    return type;
  }

  /**
   * 是否包含已删除的记录
   */
  @JsonProperty("includeDeleted")
  public JsonField<Boolean> includeDeleted() {
    return includeDeleted;
  }

  /**
   * 响应详情模式：preview 仅返回轻量摘要（前端按需调用 getResData 懒加载）；full 返回完整 responseData（插件旧 OpenAPI 默认兼容行为）
   * Allowed values: "preview", "full".
   */
  @JsonProperty("responseDetailMode")
  public JsonField<String> responseDetailMode() {
    return responseDetailMode;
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

  /**
   * 每页参考消息条数，默认 20，最多 500；为补齐轮次边界，实际返回条数可能略超
   */
  @JsonProperty("pageSize")
  public JsonField<Long> pageSize() {
    return pageSize;
  }

  /**
   * 当前锚点（如 chunkIndex）
   */
  @JsonProperty("anchor")
  public JsonField<Object> anchor() {
    return anchor;
  }

  /**
   * 向前翻页的游标 ID
   */
  @JsonProperty("prevId")
  public JsonField<String> prevId() {
    return prevId;
  }

  /**
   * 向后翻页的游标 ID
   */
  @JsonProperty("nextId")
  public JsonField<String> nextId() {
    return nextId;
  }

  /**
   * 初始定位数据 ID
   */
  @JsonProperty("initialId")
  public JsonField<String> initialId() {
    return initialId;
  }

  public static final class Builder {
    private JsonField<String> appId = JsonField.ofMissing();
    private JsonField<String> chatId = JsonField.ofMissing();
    private JsonField<Boolean> loadCustomFeedbacks = JsonField.ofMissing();
    private JsonField<String> type = JsonField.ofMissing();
    private JsonField<Boolean> includeDeleted = JsonField.ofMissing();
    private JsonField<String> responseDetailMode = JsonField.ofMissing();
    private JsonField<String> customUid = JsonField.ofMissing();
    private JsonField<AuthProxy> authProxy = JsonField.ofMissing();
    private JsonField<Long> pageSize = JsonField.ofMissing();
    private JsonField<Object> anchor = JsonField.ofMissing();
    private JsonField<String> prevId = JsonField.ofMissing();
    private JsonField<String> nextId = JsonField.ofMissing();
    private JsonField<String> initialId = JsonField.ofMissing();

    private Builder() {}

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
     * 会话 ID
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
     * 是否加载自定义反馈
     */
    public Builder loadCustomFeedbacks(Boolean value) {
      this.loadCustomFeedbacks = JsonField.ofNullable(value);
      return this;
    }

    public Builder loadCustomFeedbacksField(JsonField<Boolean> field) {
      this.loadCustomFeedbacks = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder loadCustomFeedbacksNull() {
      this.loadCustomFeedbacks = JsonField.ofNull();
      return this;
    }

    public Builder omitLoadCustomFeedbacks() {
      this.loadCustomFeedbacks = JsonField.ofMissing();
      return this;
    }

    /**
     * 获取类型，影响数据过滤规则
     * Allowed values: "normal", "outLink", "home".
     */
    public Builder type(String value) {
      this.type = JsonField.ofNullable(value);
      return this;
    }

    public Builder typeField(JsonField<String> field) {
      this.type = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder typeNull() {
      this.type = JsonField.ofNull();
      return this;
    }

    public Builder omitType() {
      this.type = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否包含已删除的记录
     */
    public Builder includeDeleted(Boolean value) {
      this.includeDeleted = JsonField.ofNullable(value);
      return this;
    }

    public Builder includeDeletedField(JsonField<Boolean> field) {
      this.includeDeleted = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder includeDeletedNull() {
      this.includeDeleted = JsonField.ofNull();
      return this;
    }

    public Builder omitIncludeDeleted() {
      this.includeDeleted = JsonField.ofMissing();
      return this;
    }

    /**
     * 响应详情模式：preview 仅返回轻量摘要（前端按需调用 getResData 懒加载）；full 返回完整 responseData（插件旧 OpenAPI 默认兼容行为）
     * Allowed values: "preview", "full".
     */
    public Builder responseDetailMode(String value) {
      this.responseDetailMode = JsonField.ofNullable(value);
      return this;
    }

    public Builder responseDetailModeField(JsonField<String> field) {
      this.responseDetailMode = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder responseDetailModeNull() {
      this.responseDetailMode = JsonField.ofNull();
      return this;
    }

    public Builder omitResponseDetailMode() {
      this.responseDetailMode = JsonField.ofMissing();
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

    /**
     * 每页参考消息条数，默认 20，最多 500；为补齐轮次边界，实际返回条数可能略超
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
     * 当前锚点（如 chunkIndex）
     */
    public Builder anchor(Object value) {
      this.anchor = JsonField.ofNullable(value);
      return this;
    }

    public Builder anchorField(JsonField<Object> field) {
      this.anchor = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder anchorNull() {
      this.anchor = JsonField.ofNull();
      return this;
    }

    public Builder omitAnchor() {
      this.anchor = JsonField.ofMissing();
      return this;
    }

    /**
     * 向前翻页的游标 ID
     */
    public Builder prevId(String value) {
      this.prevId = JsonField.ofNullable(value);
      return this;
    }

    public Builder prevIdField(JsonField<String> field) {
      this.prevId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder prevIdNull() {
      this.prevId = JsonField.ofNull();
      return this;
    }

    public Builder omitPrevId() {
      this.prevId = JsonField.ofMissing();
      return this;
    }

    /**
     * 向后翻页的游标 ID
     */
    public Builder nextId(String value) {
      this.nextId = JsonField.ofNullable(value);
      return this;
    }

    public Builder nextIdField(JsonField<String> field) {
      this.nextId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder nextIdNull() {
      this.nextId = JsonField.ofNull();
      return this;
    }

    public Builder omitNextId() {
      this.nextId = JsonField.ofMissing();
      return this;
    }

    /**
     * 初始定位数据 ID
     */
    public Builder initialId(String value) {
      this.initialId = JsonField.ofNullable(value);
      return this;
    }

    public Builder initialIdField(JsonField<String> field) {
      this.initialId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder initialIdNull() {
      this.initialId = JsonField.ofNull();
      return this;
    }

    public Builder omitInitialId() {
      this.initialId = JsonField.ofMissing();
      return this;
    }

    public ChatRecordsListByAnchorParams build() {
      return new ChatRecordsListByAnchorParams(this);
    }
  }
}
