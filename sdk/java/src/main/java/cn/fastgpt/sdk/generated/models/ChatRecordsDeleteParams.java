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
 * ChatRecordsDeleteParams represents request parameters for {@code chat.records.delete} (DELETE /core/chat/record/delete).
 */
public final class ChatRecordsDeleteParams {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("chatId")
  private final String chatId;

  @JsonProperty("contentId")
  private final JsonField<String> contentId;

  @JsonProperty("contentIds")
  private final JsonField<List<String>> contentIds;

  @JsonProperty("customUid")
  private final JsonField<String> customUid;

  @JsonProperty("authProxy")
  private final JsonField<AuthProxy> authProxy;

  private ChatRecordsDeleteParams(Builder builder) {
    this.appId = builder.appId;
    this.chatId = Objects.requireNonNull(builder.chatId, "chatId must not be null");
    this.contentId = builder.contentId;
    this.contentIds = builder.contentIds;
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
    b.contentId = this.contentId;
    b.contentIds = this.contentIds;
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
   * 要删除的消息 ID
   */
  @JsonProperty("contentId")
  public JsonField<String> contentId() {
    return contentId;
  }

  /**
   * 要删除的消息 ID 列表
   */
  @JsonProperty("contentIds")
  public JsonField<List<String>> contentIds() {
    return contentIds;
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
    private JsonField<String> contentId = JsonField.ofMissing();
    private JsonField<List<String>> contentIds = JsonField.ofMissing();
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
     * 要删除的消息 ID
     */
    public Builder contentId(String value) {
      this.contentId = JsonField.ofNullable(value);
      return this;
    }

    public Builder contentIdField(JsonField<String> field) {
      this.contentId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder contentIdNull() {
      this.contentId = JsonField.ofNull();
      return this;
    }

    public Builder omitContentId() {
      this.contentId = JsonField.ofMissing();
      return this;
    }

    /**
     * 要删除的消息 ID 列表
     */
    public Builder contentIds(List<String> value) {
      this.contentIds = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder contentIdsField(JsonField<List<String>> field) {
      this.contentIds = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder contentIdsNull() {
      this.contentIds = JsonField.ofNull();
      return this;
    }

    public Builder omitContentIds() {
      this.contentIds = JsonField.ofMissing();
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

    public ChatRecordsDeleteParams build() {
      return new ChatRecordsDeleteParams(this);
    }
  }
}
