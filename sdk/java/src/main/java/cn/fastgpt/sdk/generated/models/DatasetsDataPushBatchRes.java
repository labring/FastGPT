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
 * DatasetsDataPushBatchRes represents the response payload for {@code datasets.data.pushBatch} (POST /core/dataset/data/pushData).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsDataPushBatchRes {
  @JsonProperty("insertLen")
  private Double insertLen;

  @JsonProperty("dataIds")
  private List<String> dataIds;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsDataPushBatchRes() {}

  /**
   * 成功插入的数据条数
   */
  @JsonProperty("insertLen")
  public Double insertLen() {
    return insertLen;
  }

  /**
   * 实际插入的数据 ID 列表
   */
  @JsonProperty("dataIds")
  public List<String> dataIds() {
    return dataIds;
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
