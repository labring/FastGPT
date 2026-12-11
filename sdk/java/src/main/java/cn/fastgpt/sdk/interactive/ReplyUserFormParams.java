package cn.fastgpt.sdk.interactive;

import cn.fastgpt.sdk.AuthProxy;
import cn.fastgpt.sdk.JsonField;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Parameters for resuming a {@code userInput} form workflow interactive pause.
 */
public final class ReplyUserFormParams {
  private final JsonField<String> appId;
  private final String chatId;
  private final Map<String, Object> values;
  private final JsonField<String> interruptId;
  private final JsonField<Map<String, Object>> metadata;
  private final JsonField<Map<String, Object>> variables;
  private final JsonField<String> responseChatItemId;
  private final JsonField<Boolean> detail;
  private final JsonField<Boolean> retainDatasetCite;
  private final JsonField<Boolean> showSkillReferences;
  private final JsonField<String> customUid;
  private final JsonField<AuthProxy> authProxy;

  private ReplyUserFormParams(Builder builder) {
    this.appId = builder.appId;
    this.chatId = Objects.requireNonNull(builder.chatId, "chatId must not be null");
    this.values =
        builder.values == null
            ? Map.of()
            : Collections.unmodifiableMap(new LinkedHashMap<>(builder.values));
    this.interruptId = builder.interruptId;
    this.metadata = builder.metadata;
    this.variables = builder.variables;
    this.responseChatItemId = builder.responseChatItemId;
    this.detail = builder.detail;
    this.retainDatasetCite = builder.retainDatasetCite;
    this.showSkillReferences = builder.showSkillReferences;
    this.customUid = builder.customUid;
    this.authProxy = builder.authProxy;
  }

  public static Builder builder() {
    return new Builder();
  }

  public JsonField<String> appId() {
    return appId;
  }

  public String chatId() {
    return chatId;
  }

  public Map<String, Object> values() {
    return values;
  }

  public JsonField<String> interruptId() {
    return interruptId;
  }

  public JsonField<Map<String, Object>> metadata() {
    return metadata;
  }

  public JsonField<Map<String, Object>> variables() {
    return variables;
  }

  public JsonField<String> responseChatItemId() {
    return responseChatItemId;
  }

  public JsonField<Boolean> detail() {
    return detail;
  }

  public JsonField<Boolean> retainDatasetCite() {
    return retainDatasetCite;
  }

  public JsonField<Boolean> showSkillReferences() {
    return showSkillReferences;
  }

  public JsonField<String> customUid() {
    return customUid;
  }

  public JsonField<AuthProxy> authProxy() {
    return authProxy;
  }

  public static final class Builder {
    private JsonField<String> appId = JsonField.ofMissing();
    private String chatId;
    private Map<String, Object> values = Map.of();
    private JsonField<String> interruptId = JsonField.ofMissing();
    private JsonField<Map<String, Object>> metadata = JsonField.ofMissing();
    private JsonField<Map<String, Object>> variables = JsonField.ofMissing();
    private JsonField<String> responseChatItemId = JsonField.ofMissing();
    private JsonField<Boolean> detail = JsonField.ofMissing();
    private JsonField<Boolean> retainDatasetCite = JsonField.ofMissing();
    private JsonField<Boolean> showSkillReferences = JsonField.ofMissing();
    private JsonField<String> customUid = JsonField.ofMissing();
    private JsonField<AuthProxy> authProxy = JsonField.ofMissing();

    private Builder() {}

    public Builder appId(String appId) {
      this.appId = JsonField.ofNullable(appId);
      return this;
    }

    public Builder chatId(String chatId) {
      this.chatId = chatId;
      return this;
    }

    public Builder values(Map<String, Object> values) {
      this.values = values == null ? Map.of() : new LinkedHashMap<>(values);
      return this;
    }

    public Builder interruptId(String interruptId) {
      String trimmed = interruptId == null ? null : interruptId.trim();
      this.interruptId =
          (trimmed == null || trimmed.isEmpty())
              ? JsonField.ofMissing()
              : JsonField.of(trimmed);
      return this;
    }

    public Builder metadata(Map<String, Object> metadata) {
      this.metadata =
          metadata == null
              ? JsonField.ofNull()
              : JsonField.of(Collections.unmodifiableMap(new LinkedHashMap<>(metadata)));
      return this;
    }

    public Builder variables(Map<String, Object> variables) {
      this.variables =
          variables == null
              ? JsonField.ofNull()
              : JsonField.of(Collections.unmodifiableMap(new LinkedHashMap<>(variables)));
      return this;
    }

    public Builder responseChatItemId(String responseChatItemId) {
      this.responseChatItemId = JsonField.ofNullable(responseChatItemId);
      return this;
    }

    public Builder detail(boolean detail) {
      this.detail = JsonField.of(detail);
      return this;
    }

    public Builder retainDatasetCite(boolean retainDatasetCite) {
      this.retainDatasetCite = JsonField.of(retainDatasetCite);
      return this;
    }

    public Builder showSkillReferences(boolean showSkillReferences) {
      this.showSkillReferences = JsonField.of(showSkillReferences);
      return this;
    }

    public Builder customUid(String customUid) {
      this.customUid = JsonField.ofNullable(customUid);
      return this;
    }

    public Builder authProxy(AuthProxy authProxy) {
      this.authProxy = JsonField.ofNullable(authProxy);
      return this;
    }

    public ReplyUserFormParams build() {
      return new ReplyUserFormParams(this);
    }
  }
}
