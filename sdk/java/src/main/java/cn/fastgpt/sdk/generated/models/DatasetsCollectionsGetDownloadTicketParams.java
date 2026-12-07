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
 * DatasetsCollectionsGetDownloadTicketParams represents request parameters for {@code datasets.collections.getDownloadTicket} (POST /core/dataset/collection/getDownloadTicket).
 */
public final class DatasetsCollectionsGetDownloadTicketParams {
  @JsonProperty("datasetId")
  private final String datasetId;

  @JsonProperty("collectionIds")
  private final List<String> collectionIds;

  private DatasetsCollectionsGetDownloadTicketParams(Builder builder) {
    this.datasetId = Objects.requireNonNull(builder.datasetId, "datasetId must not be null");
    this.collectionIds = Objects.requireNonNull(builder.collectionIds, "collectionIds must not be null");
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.datasetId = this.datasetId;
    b.collectionIds = this.collectionIds;
    return b;
  }

  /**
   * 知识库 ID
   */
  @JsonProperty("datasetId")
  public String datasetId() {
    return datasetId;
  }

  /**
   * 需要下载的集合 ID 列表
   */
  @JsonProperty("collectionIds")
  public List<String> collectionIds() {
    return collectionIds;
  }

  public static final class Builder {
    private String datasetId;
    private List<String> collectionIds;

    private Builder() {}

    /**
     * 知识库 ID
     */
    public Builder datasetId(String value) {
      this.datasetId = value;
      return this;
    }

    /**
     * 需要下载的集合 ID 列表
     */
    public Builder collectionIds(List<String> value) {
      this.collectionIds = value == null ? null : List.copyOf(value);
      return this;
    }

    public DatasetsCollectionsGetDownloadTicketParams build() {
      return new DatasetsCollectionsGetDownloadTicketParams(this);
    }
  }
}
