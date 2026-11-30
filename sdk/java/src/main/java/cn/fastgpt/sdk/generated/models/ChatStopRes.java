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
 * ChatStopRes represents the response payload for {@code chat.stop} (POST /v2/chat/stop).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ChatStopRes {
  @JsonProperty("success")
  private Boolean success;

  @Deprecated
  @JsonProperty("completed")
  private Boolean completed;

  @Deprecated
  @JsonProperty("chatGenerateStatus")
  private Long chatGenerateStatus;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ChatStopRes() {}

  /**
   * 是否成功写入停止信号
   */
  @JsonProperty("success")
  public Boolean success() {
    return success;
  }

  /**
   * 是否已确认工作流完成停止；接口不等待后台收尾，因此当前固定为 false
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("completed")
  public Boolean completed() {
    return completed;
  }

  /**
   * 兼容旧客户端的保守生成状态；不表示后台工作流仍会继续调度新节点
   * Allowed values: 0, 1.
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("chatGenerateStatus")
  public Long chatGenerateStatus() {
    return chatGenerateStatus;
  }

  @JsonAnySetter
  void putAdditionalProperty(String key, Object value) {
    if (key != null) {
      this.additionalProperties.put(key, value);
    }
  }

  @JsonAnyGetter
  public Map<String, Object> additionalProperties() {
    return Collections.unmodifiableMap(additionalProperties);
  }
}
