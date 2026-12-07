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
 * ChatRecordsGetCollectionQuotesParams represents request parameters for {@code chat.records.getCollectionQuotes} (POST /core/chat/record/getCollectionQuote).
 */
public final class ChatRecordsGetCollectionQuotesParams {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("chatId")
  private final String chatId;

  @JsonProperty("chatItemDataId")
  private final String chatItemDataId;

  @JsonProperty("collectionId")
  private final String collectionId;

  @JsonProperty("pageSize")
  private final JsonField<Long> pageSize;

  @JsonProperty("anchor")
  private final JsonField<Double> anchor;

  @JsonProperty("initialId")
  private final JsonField<String> initialId;

  @JsonProperty("nextId")
  private final JsonField<String> nextId;

  @JsonProperty("prevId")
  private final JsonField<String> prevId;

  @JsonProperty("customUid")
  private final JsonField<String> customUid;

  @JsonProperty("authProxy")
  private final JsonField<AuthProxy> authProxy;

  private ChatRecordsGetCollectionQuotesParams(Builder builder) {
    this.appId = builder.appId;
    this.chatId = Objects.requireNonNull(builder.chatId, "chatId must not be null");
    this.chatItemDataId = Objects.requireNonNull(builder.chatItemDataId, "chatItemDataId must not be null");
    this.collectionId = Objects.requireNonNull(builder.collectionId, "collectionId must not be null");
    this.pageSize = builder.pageSize;
    this.anchor = builder.anchor;
    this.initialId = builder.initialId;
    this.nextId = builder.nextId;
    this.prevId = builder.prevId;
    this.customUid = builder.customUid;
    this.authProxy = builder.authProxy;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.appId = this.appId;
    b.chatId = this.chatId;
    b.chatItemDataId = this.chatItemDataId;
    b.collectionId = this.collectionId;
    b.pageSize = this.pageSize;
    b.anchor = this.anchor;
    b.initialId = this.initialId;
    b.nextId = this.nextId;
    b.prevId = this.prevId;
    b.customUid = this.customUid;
    b.authProxy = this.authProxy;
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
  public String chatId() {
    return chatId;
  }

  /**
   * 对话消息 dataId
   */
  @JsonProperty("chatItemDataId")
  public String chatItemDataId() {
    return chatItemDataId;
  }

  /**
   * 集合 ID
   */
  @JsonProperty("collectionId")
  public String collectionId() {
    return collectionId;
  }

  /**
   * 每页条数，默认 20，范围 [1, 30]
   */
  @JsonProperty("pageSize")
  public JsonField<Long> pageSize() {
    return pageSize;
  }

  /**
   * 当前锚点 chunkIndex
   */
  @JsonProperty("anchor")
  public JsonField<Double> anchor() {
    return anchor;
  }

  /**
   * 初始定位数据 ID
   */
  @JsonProperty("initialId")
  public JsonField<String> initialId() {
    return initialId;
  }

  /**
   * 向后翻页的游标 ID
   */
  @JsonProperty("nextId")
  public JsonField<String> nextId() {
    return nextId;
  }

  /**
   * 向前翻页的游标 ID
   */
  @JsonProperty("prevId")
  public JsonField<String> prevId() {
    return prevId;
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
    private JsonField<String> appId = JsonField.ofMissing();
    private String chatId;
    private String chatItemDataId;
    private String collectionId;
    private JsonField<Long> pageSize = JsonField.ofMissing();
    private JsonField<Double> anchor = JsonField.ofMissing();
    private JsonField<String> initialId = JsonField.ofMissing();
    private JsonField<String> nextId = JsonField.ofMissing();
    private JsonField<String> prevId = JsonField.ofMissing();
    private JsonField<String> customUid = JsonField.ofMissing();
    private JsonField<AuthProxy> authProxy = JsonField.ofMissing();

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
      this.chatId = value;
      return this;
    }

    /**
     * 对话消息 dataId
     */
    public Builder chatItemDataId(String value) {
      this.chatItemDataId = value;
      return this;
    }

    /**
     * 集合 ID
     */
    public Builder collectionId(String value) {
      this.collectionId = value;
      return this;
    }

    /**
     * 每页条数，默认 20，范围 [1, 30]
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
     * 当前锚点 chunkIndex
     */
    public Builder anchor(Double value) {
      this.anchor = JsonField.ofNullable(value);
      return this;
    }

    public Builder anchorField(JsonField<Double> field) {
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

    public ChatRecordsGetCollectionQuotesParams build() {
      return new ChatRecordsGetCollectionQuotesParams(this);
    }
  }
}
