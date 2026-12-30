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
 * DatasetsDataUpdateRes represents the response payload for {@code datasets.data.update} (PUT /core/dataset/data/update).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsDataUpdateRes {
  @JsonProperty("q")
  private String q;

  @JsonProperty("a")
  private String a;

  @JsonProperty("metadata")
  private Map<String, Object> metadata;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsDataUpdateRes() {}

  /**
   * 展示态问题/主文本，内部 S3 图片会替换为签名访问地址
   */
  @JsonProperty("q")
  public String q() {
    return q;
  }

  /**
   * 展示态回答/补充文本，内部 S3 图片会替换为签名访问地址
   */
  @JsonProperty("a")
  public String a() {
    return a;
  }

  /**
   * 更新后的自定义元数据（如音视频章节标题）
   */
  @JsonProperty("metadata")
  public Map<String, Object> metadata() {
    return metadata;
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
