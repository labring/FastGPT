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
 * ChatRecordsListRes represents the response payload for {@code chat.records.list} (POST /core/chat/record/getPaginationRecords).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ChatRecordsListRes {
  @JsonProperty("list")
  private List<Map<String, Object>> list;

  @JsonProperty("total")
  private Long total;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ChatRecordsListRes() {}

  /**
   * 对话列表
   */
  @JsonProperty("list")
  public List<Map<String, Object>> list() {
    return list;
  }

  /**
   * 总数
   */
  @JsonProperty("total")
  public Long total() {
    return total;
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
