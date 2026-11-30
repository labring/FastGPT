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
 * DatasetsBatchDeleteRes represents the response payload for {@code datasets.batchDelete} (POST /core/dataset/batch/delete).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsBatchDeleteRes {
  @JsonProperty("successIds")
  private List<String> successIds;

  @JsonProperty("failedIds")
  private List<String> failedIds;

  @JsonProperty("affectedIds")
  private List<String> affectedIds;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsBatchDeleteRes() {}

  /**
   * 成功处理的请求资源 ID 列表
   */
  @JsonProperty("successIds")
  public List<String> successIds() {
    return successIds;
  }

  /**
   * 处理失败的请求资源 ID 列表
   */
  @JsonProperty("failedIds")
  public List<String> failedIds() {
    return failedIds;
  }

  /**
   * 实际发生变化的资源 ID 列表；删除操作可包含被删除的子资源 ID
   */
  @JsonProperty("affectedIds")
  public List<String> affectedIds() {
    return affectedIds;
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
