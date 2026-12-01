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
 * ChatHistoriesUpdateParams represents request parameters for {@code chat.histories.update} (PUT /core/chat/history/updateHistory).
 */
public final class ChatHistoriesUpdateParams {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("chatId")
  private final String chatId;

  @JsonProperty("title")
  private final JsonField<String> title;

  @JsonProperty("customTitle")
  private final JsonField<String> customTitle;

  @JsonProperty("top")
  private final JsonField<Boolean> top;

  @JsonProperty("customUid")
  private final JsonField<String> customUid;

  @JsonProperty("authProxy")
  private final JsonField<AuthProxy> authProxy;

  private ChatHistoriesUpdateParams(Builder builder) {
    this.appId = builder.appId;
    this.chatId = Objects.requireNonNull(builder.chatId, "chatId must not be null");
    this.title = builder.title;
    this.customTitle = builder.customTitle;
    this.top = builder.top;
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
    b.title = this.title;
    b.customTitle = this.customTitle;
    b.top = this.top;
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
   * 会话ID
   */
  @JsonProperty("chatId")
  public String chatId() {
    return chatId;
  }

  /**
   * 标题
   */
  @JsonProperty("title")
  public JsonField<String> title() {
    return title;
  }

  /**
   * 自定义标题
   */
  @JsonProperty("customTitle")
  public JsonField<String> customTitle() {
    return customTitle;
  }

  /**
   * 是否置顶
   */
  @JsonProperty("top")
  public JsonField<Boolean> top() {
    return top;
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
    private JsonField<String> title = JsonField.ofMissing();
    private JsonField<String> customTitle = JsonField.ofMissing();
    private JsonField<Boolean> top = JsonField.ofMissing();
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
     * 会话ID
     */
    public Builder chatId(String value) {
      this.chatId = value;
      return this;
    }

    /**
     * 标题
     */
    public Builder title(String value) {
      this.title = JsonField.ofNullable(value);
      return this;
    }

    public Builder titleField(JsonField<String> field) {
      this.title = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder titleNull() {
      this.title = JsonField.ofNull();
      return this;
    }

    public Builder omitTitle() {
      this.title = JsonField.ofMissing();
      return this;
    }

    /**
     * 自定义标题
     */
    public Builder customTitle(String value) {
      this.customTitle = JsonField.ofNullable(value);
      return this;
    }

    public Builder customTitleField(JsonField<String> field) {
      this.customTitle = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder customTitleNull() {
      this.customTitle = JsonField.ofNull();
      return this;
    }

    public Builder omitCustomTitle() {
      this.customTitle = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否置顶
     */
    public Builder top(Boolean value) {
      this.top = JsonField.ofNullable(value);
      return this;
    }

    public Builder topField(JsonField<Boolean> field) {
      this.top = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder topNull() {
      this.top = JsonField.ofNull();
      return this;
    }

    public Builder omitTop() {
      this.top = JsonField.ofMissing();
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

    public ChatHistoriesUpdateParams build() {
      return new ChatHistoriesUpdateParams(this);
    }
  }
}
