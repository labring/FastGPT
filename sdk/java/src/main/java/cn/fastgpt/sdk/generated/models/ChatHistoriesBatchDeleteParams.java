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
 * ChatHistoriesBatchDeleteParams represents request parameters for {@code chat.histories.batchDelete} (POST /core/chat/history/batchDelete).
 */
public final class ChatHistoriesBatchDeleteParams {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  @JsonProperty("chatIds")
  private final List<String> chatIds;

  private ChatHistoriesBatchDeleteParams(Builder builder) {
    this.appId = builder.appId;
    this.chatIds = Objects.requireNonNull(builder.chatIds, "chatIds must not be null");
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.appId = this.appId;
    b.chatIds = this.chatIds;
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
   * 会话 ID 列表
   */
  @JsonProperty("chatIds")
  public List<String> chatIds() {
    return chatIds;
  }

  public static final class Builder {
    private JsonField<String> appId = JsonField.ofMissing();
    private List<String> chatIds;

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
     * 会话 ID 列表
     */
    public Builder chatIds(List<String> value) {
      this.chatIds = value == null ? null : List.copyOf(value);
      return this;
    }

    public ChatHistoriesBatchDeleteParams build() {
      return new ChatHistoriesBatchDeleteParams(this);
    }
  }
}
