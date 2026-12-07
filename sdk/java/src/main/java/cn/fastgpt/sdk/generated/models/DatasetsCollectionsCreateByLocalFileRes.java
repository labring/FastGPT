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
 * DatasetsCollectionsCreateByLocalFileRes represents the response payload for {@code datasets.collections.createByLocalFile} (POST /core/dataset/collection/create/localFile).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsCollectionsCreateByLocalFileRes {
  @JsonProperty("collectionId")
  private String collectionId;

  @JsonProperty("results")
  private DatasetsCollectionsCreateByLocalFileResResults results;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsCollectionsCreateByLocalFileRes() {}

  /**
   * 新创建的集合 ID
   */
  @JsonProperty("collectionId")
  public String collectionId() {
    return collectionId;
  }

  /**
   * 数据插入结果
   */
  @JsonProperty("results")
  public DatasetsCollectionsCreateByLocalFileResResults results() {
    return results;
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

  /**
   * 数据插入结果
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsCreateByLocalFileResResults {
    @JsonProperty("insertLen")
    private Double insertLen;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsCreateByLocalFileResResults() {}

    /**
     * 成功插入的数据条数
     */
    @JsonProperty("insertLen")
    public Double insertLen() {
      return insertLen;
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
}
