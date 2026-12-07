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
 * ChatFeedbacksUpdateUserParams represents request parameters for {@code chat.feedbacks.updateUser} (POST /core/chat/feedback/updateUserFeedback).
 */
public final class ChatFeedbacksUpdateUserParams {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("chatId")
  private final String chatId;

  @JsonProperty("dataId")
  private final String dataId;

  @JsonProperty("userGoodFeedback")
  private final JsonField<String> userGoodFeedback;

  @JsonProperty("userBadFeedback")
  private final JsonField<String> userBadFeedback;

  @JsonProperty("customUid")
  private final JsonField<String> customUid;

  @JsonProperty("authProxy")
  private final JsonField<AuthProxy> authProxy;

  private ChatFeedbacksUpdateUserParams(Builder builder) {
    this.appId = builder.appId;
    this.chatId = Objects.requireNonNull(builder.chatId, "chatId must not be null");
    this.dataId = Objects.requireNonNull(builder.dataId, "dataId must not be null");
    this.userGoodFeedback = builder.userGoodFeedback;
    this.userBadFeedback = builder.userBadFeedback;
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
    b.dataId = this.dataId;
    b.userGoodFeedback = this.userGoodFeedback;
    b.userBadFeedback = this.userBadFeedback;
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
   * 对话 ID
   */
  @JsonProperty("chatId")
  public String chatId() {
    return chatId;
  }

  /**
   * 消息数据 ID
   */
  @JsonProperty("dataId")
  public String dataId() {
    return dataId;
  }

  /**
   * 用户好评反馈内容
   */
  @JsonProperty("userGoodFeedback")
  public JsonField<String> userGoodFeedback() {
    return userGoodFeedback;
  }

  /**
   * 用户差评反馈内容
   */
  @JsonProperty("userBadFeedback")
  public JsonField<String> userBadFeedback() {
    return userBadFeedback;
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
    private String dataId;
    private JsonField<String> userGoodFeedback = JsonField.ofMissing();
    private JsonField<String> userBadFeedback = JsonField.ofMissing();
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
     * 对话 ID
     */
    public Builder chatId(String value) {
      this.chatId = value;
      return this;
    }

    /**
     * 消息数据 ID
     */
    public Builder dataId(String value) {
      this.dataId = value;
      return this;
    }

    /**
     * 用户好评反馈内容
     */
    public Builder userGoodFeedback(String value) {
      this.userGoodFeedback = JsonField.ofNullable(value);
      return this;
    }

    public Builder userGoodFeedbackField(JsonField<String> field) {
      this.userGoodFeedback = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder userGoodFeedbackNull() {
      this.userGoodFeedback = JsonField.ofNull();
      return this;
    }

    public Builder omitUserGoodFeedback() {
      this.userGoodFeedback = JsonField.ofMissing();
      return this;
    }

    /**
     * 用户差评反馈内容
     */
    public Builder userBadFeedback(String value) {
      this.userBadFeedback = JsonField.ofNullable(value);
      return this;
    }

    public Builder userBadFeedbackField(JsonField<String> field) {
      this.userBadFeedback = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder userBadFeedbackNull() {
      this.userBadFeedback = JsonField.ofNull();
      return this;
    }

    public Builder omitUserBadFeedback() {
      this.userBadFeedback = JsonField.ofMissing();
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

    public ChatFeedbacksUpdateUserParams build() {
      return new ChatFeedbacksUpdateUserParams(this);
    }
  }
}
