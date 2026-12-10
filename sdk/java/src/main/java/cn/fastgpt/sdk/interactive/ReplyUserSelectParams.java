package cn.fastgpt.sdk.interactive;

import cn.fastgpt.sdk.AuthProxy;
import cn.fastgpt.sdk.JsonField;
import cn.fastgpt.sdk.generated.models.ChatCompletionsV2Params;
import cn.fastgpt.sdk.generated.models.ChatMessage;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Parameters for resuming a {@code userSelect} workflow interactive pause.
 */
public final class ReplyUserSelectParams {
  private final ChatCompletionsV2Params base;
  private final String chatId;
  private final String value;

  private ReplyUserSelectParams(Builder builder) {
    this.chatId = Objects.requireNonNull(builder.chatId, "chatId must not be null");
    this.value = Objects.requireNonNull(builder.value, "value must not be null");
    this.base = builder.base.build();
  }

  public static Builder builder() {
    return new Builder();
  }

  public JsonField<String> appId() { return base.appId(); }
  public String chatId() { return chatId; }
  public String value() { return value; }
  public JsonField<String> interruptId() { return base.interruptId(); }
  public JsonField<Map<String, Object>> metadata() { return base.metadata(); }
  public JsonField<Map<String, Object>> variables() { return base.variables(); }
  public JsonField<String> responseChatItemId() { return base.responseChatItemId(); }
  public JsonField<Boolean> detail() { return base.detail(); }
  public JsonField<Boolean> retainDatasetCite() { return base.retainDatasetCite(); }
  public JsonField<Boolean> showSkillReferences() { return base.showSkillReferences(); }
  public JsonField<String> customUid() { return base.customUid(); }
  public JsonField<AuthProxy> authProxy() { return base.authProxy(); }

  ChatCompletionsV2Params toCompletionParams() {
    return base.toBuilder().chatId(chatId).messages(List.of(ChatMessage.user(value))).build();
  }

  public static final class Builder {
    private final ChatCompletionsV2Params.Builder base = ChatCompletionsV2Params.builder();
    private String chatId;
    private String value;

    private Builder() {}

    public Builder appId(String appId) { base.appId(appId); return this; }
    public Builder chatId(String chatId) { this.chatId = chatId; return this; }
    public Builder value(String value) { this.value = value; return this; }

    public Builder interruptId(String interruptId) {
      String trimmed = interruptId == null ? null : interruptId.trim();
      if (trimmed == null || trimmed.isEmpty()) {
        base.omitInterruptId();
      } else {
        base.interruptId(trimmed);
      }
      return this;
    }

    public Builder metadata(Map<String, Object> metadata) { base.metadata(metadata); return this; }
    public Builder variables(Map<String, Object> variables) { base.variables(variables); return this; }
    public Builder responseChatItemId(String responseChatItemId) { base.responseChatItemId(responseChatItemId); return this; }
    public Builder detail(boolean detail) { base.detail(detail); return this; }
    public Builder retainDatasetCite(boolean retainDatasetCite) { base.retainDatasetCite(retainDatasetCite); return this; }
    public Builder showSkillReferences(boolean showSkillReferences) { base.showSkillReferences(showSkillReferences); return this; }
    public Builder customUid(String customUid) { base.customUid(customUid); return this; }
    public Builder authProxy(AuthProxy authProxy) { base.authProxy(authProxy); return this; }

    public ReplyUserSelectParams build() {
      return new ReplyUserSelectParams(this);
    }
  }
}
