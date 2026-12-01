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
 * DatasetsCollectionsDeleteParams represents request parameters for {@code datasets.collections.delete} (POST /core/dataset/collection/delete).
 */
public sealed interface DatasetsCollectionsDeleteParams {

  static ById.Builder byIdBuilder() {
    return ById.builder();
  }

  static ByCollectionIds.Builder byCollectionIdsBuilder() {
    return ByCollectionIds.builder();
  }

  static ByApiFiles.Builder byApiFilesBuilder() {
    return ByApiFiles.builder();
  }

  static DatasetsCollectionsDeleteParams ofRaw(Object rawValue) {
    return new RawVariant(rawValue);
  }

  static ById byId(String collectionId) {
    return ById.builder().id(collectionId).build();
  }

  static ByCollectionIds byCollectionIds(List<String> collectionIds) {
    return ByCollectionIds.builder().collectionIds(collectionIds).build();
  }

  static ByCollectionIds byCollectionIds(String... collectionIds) {
    return ByCollectionIds.builder().collectionIds(List.of(collectionIds)).build();
  }

  static ByApiFiles byApiFiles(String datasetId, List<String> apiFileIds) {
    return ByApiFiles.builder().datasetId(datasetId).apiFileIds(apiFileIds).build();
  }

  /**
   * 删除单个集合及其全部子集合
   */
  public static final class ById implements DatasetsCollectionsDeleteParams {
    @JsonProperty("id")
    private final String id;

    private ById(Builder builder) {
      this.id = Objects.requireNonNull(builder.id, "id must not be null");
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.id = this.id;
      return b;
    }

    /**
     * 集合 ID，删除该集合及其全部子集合
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    public static final class Builder {
      private String id;

      private Builder() {}

      /**
       * 集合 ID，删除该集合及其全部子集合
       */
      public Builder id(String value) {
        this.id = value;
        return this;
      }

      public ById build() {
        return new ById(this);
      }
    }
  }

  /**
   * 批量删除多个集合及其全部子集合
   */
  public static final class ByCollectionIds implements DatasetsCollectionsDeleteParams {
    @JsonProperty("collectionIds")
    private final List<String> collectionIds;

    private ByCollectionIds(Builder builder) {
      this.collectionIds = Objects.requireNonNull(builder.collectionIds, "collectionIds must not be null");
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.collectionIds = this.collectionIds;
      return b;
    }

    /**
     * 集合 ID 列表，删除每个集合及其全部子集合
     */
    @JsonProperty("collectionIds")
    public List<String> collectionIds() {
      return collectionIds;
    }

    public static final class Builder {
      private List<String> collectionIds;

      private Builder() {}

      /**
       * 集合 ID 列表，删除每个集合及其全部子集合
       */
      public Builder collectionIds(List<String> value) {
        this.collectionIds = value == null ? null : List.copyOf(value);
        return this;
      }

      public ByCollectionIds build() {
        return new ByCollectionIds(this);
      }
    }
  }

  /**
   * 外部集成只知道外部文件或目录 ID 时使用：在指定知识库内按 apiFileId 定位集合，删除命中的集合及其全部子集合
   */
  public static final class ByApiFiles implements DatasetsCollectionsDeleteParams {
    @JsonProperty("datasetId")
    private final String datasetId;

    @JsonProperty("apiFileIds")
    private final List<String> apiFileIds;

    private ByApiFiles(Builder builder) {
      this.datasetId = Objects.requireNonNull(builder.datasetId, "datasetId must not be null");
      this.apiFileIds = Objects.requireNonNull(builder.apiFileIds, "apiFileIds must not be null");
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.datasetId = this.datasetId;
      b.apiFileIds = this.apiFileIds;
      return b;
    }

    /**
     * API 文件库对应的知识库 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * API 文件库的外部文件或目录 ID 列表；全部未命中时返回集合不存在
     */
    @JsonProperty("apiFileIds")
    public List<String> apiFileIds() {
      return apiFileIds;
    }

    public static final class Builder {
      private String datasetId;
      private List<String> apiFileIds;

      private Builder() {}

      /**
       * API 文件库对应的知识库 ID
       */
      public Builder datasetId(String value) {
        this.datasetId = value;
        return this;
      }

      /**
       * API 文件库的外部文件或目录 ID 列表；全部未命中时返回集合不存在
       */
      public Builder apiFileIds(List<String> value) {
        this.apiFileIds = value == null ? null : List.copyOf(value);
        return this;
      }

      public ByApiFiles build() {
        return new ByApiFiles(this);
      }
    }
  }

  public static final class RawVariant implements DatasetsCollectionsDeleteParams {
    private final Object value;

    public RawVariant(Object value) {
      this.value = value;
    }

    @JsonValue
    public Object value() {
      return value;
    }
  }
}
