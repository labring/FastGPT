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
 * ChatCompletionsV2Params represents request parameters for {@code chat.completionsV2} (POST /v2/chat/completions).
 */
public final class ChatCompletionsV2Params {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("chatId")
  private final JsonField<String> chatId;

  @JsonProperty("metadata")
  private final JsonField<Map<String, Object>> metadata;

  @JsonProperty("messages")
  private final JsonField<List<ChatMessage>> messages;

  @JsonProperty("variables")
  private final JsonField<Map<String, Object>> variables;

  @JsonProperty("responseChatItemId")
  private final JsonField<String> responseChatItemId;

  @JsonProperty("detail")
  private final JsonField<Boolean> detail;

  @JsonProperty("retainDatasetCite")
  private final JsonField<Boolean> retainDatasetCite;

  @JsonProperty("showSkillReferences")
  private final JsonField<Boolean> showSkillReferences;

  @JsonProperty("interruptId")
  private final JsonField<String> interruptId;

  @JsonProperty("interruptAction")
  private final JsonField<String> interruptAction;

  @JsonProperty("customUid")
  private final JsonField<String> customUid;

  @JsonProperty("authProxy")
  private final JsonField<AuthProxy> authProxy;

  private ChatCompletionsV2Params(Builder builder) {
    this.appId = builder.appId;
    this.chatId = builder.chatId;
    this.metadata = builder.metadata;
    this.messages = builder.messages;
    this.variables = builder.variables;
    this.responseChatItemId = builder.responseChatItemId;
    this.detail = builder.detail;
    this.retainDatasetCite = builder.retainDatasetCite;
    this.showSkillReferences = builder.showSkillReferences;
    this.interruptId = builder.interruptId;
    this.interruptAction = builder.interruptAction;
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
    b.metadata = this.metadata;
    b.messages = this.messages;
    b.variables = this.variables;
    b.responseChatItemId = this.responseChatItemId;
    b.detail = this.detail;
    b.retainDatasetCite = this.retainDatasetCite;
    b.showSkillReferences = this.showSkillReferences;
    b.interruptId = this.interruptId;
    b.interruptAction = this.interruptAction;
    b.customUid = this.customUid;
    b.authProxy = this.authProxy;
    return b;
  }

  /**
   * 应用 ID。APP API Key 忽略该字段及 SDK 后缀，以 Key 绑定应用为准；个人密钥按 body.appId &gt; Authorization 的 key-appId 后缀解析。后缀不写入数据库
   */
  @JsonProperty("appId")
  public JsonField<String> appId() {
    return appId;
  }

  /**
   * 会话 ID；未传入或传入空字符串时自动生成新会话 ID
   */
  @JsonProperty("chatId")
  public JsonField<String> chatId() {
    return chatId;
  }

  /**
   * 元数据
   */
  @JsonProperty("metadata")
  public JsonField<Map<String, Object>> metadata() {
    return metadata;
  }

  /**
   * 消息列表
   */
  @JsonProperty("messages")
  public JsonField<List<ChatMessage>> messages() {
    return messages;
  }

  /**
   * 全局变量或插件输入
   */
  @JsonProperty("variables")
  public JsonField<Map<String, Object>> variables() {
    return variables;
  }

  /**
   * 自定义响应的 assistant 的消息 ID，如果不传入，则自动生成一个
   */
  @JsonProperty("responseChatItemId")
  public JsonField<String> responseChatItemId() {
    return responseChatItemId;
  }

  /**
   * 是否返回详细信息，包括 reasoning_content, tool_calls, usage 等
   */
  @JsonProperty("detail")
  public JsonField<Boolean> detail() {
    return detail;
  }

  /**
   * 是否保留数据集引用
   */
  @JsonProperty("retainDatasetCite")
  public JsonField<Boolean> retainDatasetCite() {
    return retainDatasetCite;
  }

  /**
   * 是否显示技能引用
   */
  @JsonProperty("showSkillReferences")
  public JsonField<Boolean> showSkillReferences() {
    return showSkillReferences;
  }

  /**
   * 交互断点续跑时传入的服务端中断 ID；显式传入但已过期或不匹配将被明确拒绝
   */
  @JsonProperty("interruptId")
  public JsonField<String> interruptId() {
    return interruptId;
  }

  /**
   * 对当前活跃交互断点的显式控制动作（cancel 表示放弃断点并按普通新轮次执行）
   * Fixed value: "cancel".
   */
  @JsonProperty("interruptAction")
  public JsonField<String> interruptAction() {
    return interruptAction;
  }

  /**
   * API Key 调用时由接入方后端提供的使用者 ID，FastGPT 4.18.0 及以上支持，最长 1024 字符；不改变鉴权成员，与 authProxy 互斥。新会话空字符串沿用默认使用者；已有会话必须与首次使用者一致，已绑定 customUid 后漏传、传空或更换均拒绝；分享链接使用 outLinkAuthData.outLinkUid，不使用此字段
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
    private JsonField<String> chatId = JsonField.ofMissing();
    private JsonField<Map<String, Object>> metadata = JsonField.ofMissing();
    private JsonField<List<ChatMessage>> messages = JsonField.ofMissing();
    private JsonField<Map<String, Object>> variables = JsonField.ofMissing();
    private JsonField<String> responseChatItemId = JsonField.ofMissing();
    private JsonField<Boolean> detail = JsonField.ofMissing();
    private JsonField<Boolean> retainDatasetCite = JsonField.ofMissing();
    private JsonField<Boolean> showSkillReferences = JsonField.ofMissing();
    private JsonField<String> interruptId = JsonField.ofMissing();
    private JsonField<String> interruptAction = JsonField.ofMissing();
    private JsonField<String> customUid = JsonField.ofMissing();
    private JsonField<AuthProxy> authProxy = JsonField.ofMissing();

    private Builder() {}

    /**
     * 应用 ID。APP API Key 忽略该字段及 SDK 后缀，以 Key 绑定应用为准；个人密钥按 body.appId &gt; Authorization 的 key-appId 后缀解析。后缀不写入数据库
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
     * 会话 ID；未传入或传入空字符串时自动生成新会话 ID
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
     * 元数据
     */
    public Builder metadata(Map<String, Object> value) {
      this.metadata = value == null ? JsonField.ofNull() : JsonField.of(Collections.unmodifiableMap(new LinkedHashMap<>(value)));
      return this;
    }

    public Builder metadataField(JsonField<Map<String, Object>> field) {
      this.metadata = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder metadataNull() {
      this.metadata = JsonField.ofNull();
      return this;
    }

    public Builder omitMetadata() {
      this.metadata = JsonField.ofMissing();
      return this;
    }

    /**
     * 消息列表
     */
    public Builder messages(List<ChatMessage> value) {
      this.messages = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder messagesField(JsonField<List<ChatMessage>> field) {
      this.messages = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder messagesNull() {
      this.messages = JsonField.ofNull();
      return this;
    }

    public Builder omitMessages() {
      this.messages = JsonField.ofMissing();
      return this;
    }

    /**
     * 全局变量或插件输入
     */
    public Builder variables(Map<String, Object> value) {
      this.variables = value == null ? JsonField.ofNull() : JsonField.of(Collections.unmodifiableMap(new LinkedHashMap<>(value)));
      return this;
    }

    public Builder variablesField(JsonField<Map<String, Object>> field) {
      this.variables = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder variablesNull() {
      this.variables = JsonField.ofNull();
      return this;
    }

    public Builder omitVariables() {
      this.variables = JsonField.ofMissing();
      return this;
    }

    /**
     * 自定义响应的 assistant 的消息 ID，如果不传入，则自动生成一个
     */
    public Builder responseChatItemId(String value) {
      this.responseChatItemId = JsonField.ofNullable(value);
      return this;
    }

    public Builder responseChatItemIdField(JsonField<String> field) {
      this.responseChatItemId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder responseChatItemIdNull() {
      this.responseChatItemId = JsonField.ofNull();
      return this;
    }

    public Builder omitResponseChatItemId() {
      this.responseChatItemId = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否返回详细信息，包括 reasoning_content, tool_calls, usage 等
     */
    public Builder detail(Boolean value) {
      this.detail = JsonField.ofNullable(value);
      return this;
    }

    public Builder detailField(JsonField<Boolean> field) {
      this.detail = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder detailNull() {
      this.detail = JsonField.ofNull();
      return this;
    }

    public Builder omitDetail() {
      this.detail = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否保留数据集引用
     */
    public Builder retainDatasetCite(Boolean value) {
      this.retainDatasetCite = JsonField.ofNullable(value);
      return this;
    }

    public Builder retainDatasetCiteField(JsonField<Boolean> field) {
      this.retainDatasetCite = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder retainDatasetCiteNull() {
      this.retainDatasetCite = JsonField.ofNull();
      return this;
    }

    public Builder omitRetainDatasetCite() {
      this.retainDatasetCite = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否显示技能引用
     */
    public Builder showSkillReferences(Boolean value) {
      this.showSkillReferences = JsonField.ofNullable(value);
      return this;
    }

    public Builder showSkillReferencesField(JsonField<Boolean> field) {
      this.showSkillReferences = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder showSkillReferencesNull() {
      this.showSkillReferences = JsonField.ofNull();
      return this;
    }

    public Builder omitShowSkillReferences() {
      this.showSkillReferences = JsonField.ofMissing();
      return this;
    }

    /**
     * 交互断点续跑时传入的服务端中断 ID；显式传入但已过期或不匹配将被明确拒绝
     */
    public Builder interruptId(String value) {
      this.interruptId = JsonField.ofNullable(value);
      return this;
    }

    public Builder interruptIdField(JsonField<String> field) {
      this.interruptId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder interruptIdNull() {
      this.interruptId = JsonField.ofNull();
      return this;
    }

    public Builder omitInterruptId() {
      this.interruptId = JsonField.ofMissing();
      return this;
    }

    /**
     * 对当前活跃交互断点的显式控制动作（cancel 表示放弃断点并按普通新轮次执行）
     * Fixed value: "cancel".
     */
    public Builder interruptAction(String value) {
      this.interruptAction = JsonField.ofNullable(value);
      return this;
    }

    public Builder interruptActionField(JsonField<String> field) {
      this.interruptAction = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder interruptActionNull() {
      this.interruptAction = JsonField.ofNull();
      return this;
    }

    public Builder omitInterruptAction() {
      this.interruptAction = JsonField.ofMissing();
      return this;
    }

    /**
     * API Key 调用时由接入方后端提供的使用者 ID，FastGPT 4.18.0 及以上支持，最长 1024 字符；不改变鉴权成员，与 authProxy 互斥。新会话空字符串沿用默认使用者；已有会话必须与首次使用者一致，已绑定 customUid 后漏传、传空或更换均拒绝；分享链接使用 outLinkAuthData.outLinkUid，不使用此字段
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

    public ChatCompletionsV2Params build() {
      return new ChatCompletionsV2Params(this);
    }
  }
}
