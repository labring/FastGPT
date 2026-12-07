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
 * DatasetsCollectionsUpdateParams represents request parameters for {@code datasets.collections.update} (POST /core/dataset/collection/update).
 */
public sealed interface DatasetsCollectionsUpdateParams {

  static ById.Builder byIdBuilder() {
    return ById.builder();
  }

  static ByExternalFile.Builder byExternalFileBuilder() {
    return ByExternalFile.builder();
  }

  static DatasetsCollectionsUpdateParams ofRaw(Object rawValue) {
    return new RawVariant(rawValue);
  }

  /**
   * DatasetsCollectionsUpdateParams ById variant.
   */
  public static final class ById implements DatasetsCollectionsUpdateParams {
    @JsonProperty("id")
    private final String id;

    @JsonProperty("parentId")
    private final JsonField<String> parentId;

    @JsonProperty("name")
    private final JsonField<String> name;

    @JsonProperty("tags")
    private final JsonField<List<DatasetTagInput>> tags;

    @JsonProperty("forbid")
    private final JsonField<Boolean> forbid;

    @JsonProperty("syncChildren")
    private final JsonField<Boolean> syncChildren;

    @JsonProperty("createTime")
    private final JsonField<String> createTime;

    @JsonProperty("datasetId")
    private final JsonField<String> datasetId;

    @JsonProperty("externalFileId")
    private final JsonField<String> externalFileId;

    private ById(Builder builder) {
      this.id = Objects.requireNonNull(builder.id, "id must not be null");
      this.parentId = builder.parentId;
      this.name = builder.name;
      this.tags = builder.tags;
      this.forbid = builder.forbid;
      this.syncChildren = builder.syncChildren;
      this.createTime = builder.createTime;
      this.datasetId = builder.datasetId;
      this.externalFileId = builder.externalFileId;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.id = this.id;
      b.parentId = this.parentId;
      b.name = this.name;
      b.tags = this.tags;
      b.forbid = this.forbid;
      b.syncChildren = this.syncChildren;
      b.createTime = this.createTime;
      b.datasetId = this.datasetId;
      b.externalFileId = this.externalFileId;
      return b;
    }

    /**
     * 集合ID，与 datasetId+externalFileId 二选一
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 父级目录ID
     */
    @JsonProperty("parentId")
    public JsonField<String> parentId() {
      return parentId;
    }

    /**
     * 集合名称
     */
    @JsonProperty("name")
    public JsonField<String> name() {
      return name;
    }

    /**
     * 标签列表（支持 String 旧格式 或 { tag, value } 新格式）
     */
    @JsonProperty("tags")
    public JsonField<List<DatasetTagInput>> tags() {
      return tags;
    }

    /**
     * 是否禁用
     */
    @JsonProperty("forbid")
    public JsonField<Boolean> forbid() {
      return forbid;
    }

    /**
     * 是否自动同步该 API 目录下的新增子级（仅 API 目录生效）
     */
    @JsonProperty("syncChildren")
    public JsonField<Boolean> syncChildren() {
      return syncChildren;
    }

    /**
     * 创建时间
     */
    @JsonProperty("createTime")
    public JsonField<String> createTime() {
      return createTime;
    }

    /**
     * 数据集ID，配合 externalFileId 使用
     */
    @JsonProperty("datasetId")
    public JsonField<String> datasetId() {
      return datasetId;
    }

    /**
     * 外部文件ID，配合 datasetId 使用
     */
    @JsonProperty("externalFileId")
    public JsonField<String> externalFileId() {
      return externalFileId;
    }

    public static final class Builder {
      private String id;
      private JsonField<String> parentId = JsonField.ofMissing();
      private JsonField<String> name = JsonField.ofMissing();
      private JsonField<List<DatasetTagInput>> tags = JsonField.ofMissing();
      private JsonField<Boolean> forbid = JsonField.ofMissing();
      private JsonField<Boolean> syncChildren = JsonField.ofMissing();
      private JsonField<String> createTime = JsonField.ofMissing();
      private JsonField<String> datasetId = JsonField.ofMissing();
      private JsonField<String> externalFileId = JsonField.ofMissing();

      private Builder() {}

      /**
       * 集合ID，与 datasetId+externalFileId 二选一
       */
      public Builder id(String value) {
        this.id = value;
        return this;
      }

      /**
       * 父级目录ID
       */
      public Builder parentId(String value) {
        this.parentId = JsonField.ofNullable(value);
        return this;
      }

      public Builder parentIdField(JsonField<String> field) {
        this.parentId = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder parentIdNull() {
        this.parentId = JsonField.ofNull();
        return this;
      }

      public Builder omitParentId() {
        this.parentId = JsonField.ofMissing();
        return this;
      }

      /**
       * 集合名称
       */
      public Builder name(String value) {
        this.name = JsonField.ofNullable(value);
        return this;
      }

      public Builder nameField(JsonField<String> field) {
        this.name = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder nameNull() {
        this.name = JsonField.ofNull();
        return this;
      }

      public Builder omitName() {
        this.name = JsonField.ofMissing();
        return this;
      }

      /**
       * 标签列表（支持 String 旧格式 或 { tag, value } 新格式）
       */
      public Builder tags(List<DatasetTagInput> value) {
        this.tags = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
        return this;
      }

      public Builder tagsField(JsonField<List<DatasetTagInput>> field) {
        this.tags = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder tagsNull() {
        this.tags = JsonField.ofNull();
        return this;
      }

      public Builder omitTags() {
        this.tags = JsonField.ofMissing();
        return this;
      }

      /**
       * 是否禁用
       */
      public Builder forbid(Boolean value) {
        this.forbid = JsonField.ofNullable(value);
        return this;
      }

      public Builder forbidField(JsonField<Boolean> field) {
        this.forbid = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder forbidNull() {
        this.forbid = JsonField.ofNull();
        return this;
      }

      public Builder omitForbid() {
        this.forbid = JsonField.ofMissing();
        return this;
      }

      /**
       * 是否自动同步该 API 目录下的新增子级（仅 API 目录生效）
       */
      public Builder syncChildren(Boolean value) {
        this.syncChildren = JsonField.ofNullable(value);
        return this;
      }

      public Builder syncChildrenField(JsonField<Boolean> field) {
        this.syncChildren = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder syncChildrenNull() {
        this.syncChildren = JsonField.ofNull();
        return this;
      }

      public Builder omitSyncChildren() {
        this.syncChildren = JsonField.ofMissing();
        return this;
      }

      /**
       * 创建时间
       */
      public Builder createTime(String value) {
        this.createTime = JsonField.ofNullable(value);
        return this;
      }

      public Builder createTimeField(JsonField<String> field) {
        this.createTime = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder createTimeNull() {
        this.createTime = JsonField.ofNull();
        return this;
      }

      public Builder omitCreateTime() {
        this.createTime = JsonField.ofMissing();
        return this;
      }

      /**
       * 数据集ID，配合 externalFileId 使用
       */
      public Builder datasetId(String value) {
        this.datasetId = JsonField.ofNullable(value);
        return this;
      }

      public Builder datasetIdField(JsonField<String> field) {
        this.datasetId = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder datasetIdNull() {
        this.datasetId = JsonField.ofNull();
        return this;
      }

      public Builder omitDatasetId() {
        this.datasetId = JsonField.ofMissing();
        return this;
      }

      /**
       * 外部文件ID，配合 datasetId 使用
       */
      public Builder externalFileId(String value) {
        this.externalFileId = JsonField.ofNullable(value);
        return this;
      }

      public Builder externalFileIdField(JsonField<String> field) {
        this.externalFileId = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder externalFileIdNull() {
        this.externalFileId = JsonField.ofNull();
        return this;
      }

      public Builder omitExternalFileId() {
        this.externalFileId = JsonField.ofMissing();
        return this;
      }

      public ById build() {
        return new ById(this);
      }
    }
  }

  /**
   * DatasetsCollectionsUpdateParams ByExternalFile variant.
   */
  public static final class ByExternalFile implements DatasetsCollectionsUpdateParams {
    @JsonProperty("id")
    private final JsonField<String> id;

    @JsonProperty("parentId")
    private final JsonField<String> parentId;

    @JsonProperty("name")
    private final JsonField<String> name;

    @JsonProperty("tags")
    private final JsonField<List<DatasetTagInput>> tags;

    @JsonProperty("forbid")
    private final JsonField<Boolean> forbid;

    @JsonProperty("syncChildren")
    private final JsonField<Boolean> syncChildren;

    @JsonProperty("createTime")
    private final JsonField<String> createTime;

    @JsonProperty("datasetId")
    private final String datasetId;

    @JsonProperty("externalFileId")
    private final String externalFileId;

    private ByExternalFile(Builder builder) {
      this.id = builder.id;
      this.parentId = builder.parentId;
      this.name = builder.name;
      this.tags = builder.tags;
      this.forbid = builder.forbid;
      this.syncChildren = builder.syncChildren;
      this.createTime = builder.createTime;
      this.datasetId = Objects.requireNonNull(builder.datasetId, "datasetId must not be null");
      this.externalFileId = Objects.requireNonNull(builder.externalFileId, "externalFileId must not be null");
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.id = this.id;
      b.parentId = this.parentId;
      b.name = this.name;
      b.tags = this.tags;
      b.forbid = this.forbid;
      b.syncChildren = this.syncChildren;
      b.createTime = this.createTime;
      b.datasetId = this.datasetId;
      b.externalFileId = this.externalFileId;
      return b;
    }

    /**
     * 集合ID，与 datasetId+externalFileId 二选一
     */
    @JsonProperty("id")
    public JsonField<String> id() {
      return id;
    }

    /**
     * 父级目录ID
     */
    @JsonProperty("parentId")
    public JsonField<String> parentId() {
      return parentId;
    }

    /**
     * 集合名称
     */
    @JsonProperty("name")
    public JsonField<String> name() {
      return name;
    }

    /**
     * 标签列表（支持 String 旧格式 或 { tag, value } 新格式）
     */
    @JsonProperty("tags")
    public JsonField<List<DatasetTagInput>> tags() {
      return tags;
    }

    /**
     * 是否禁用
     */
    @JsonProperty("forbid")
    public JsonField<Boolean> forbid() {
      return forbid;
    }

    /**
     * 是否自动同步该 API 目录下的新增子级（仅 API 目录生效）
     */
    @JsonProperty("syncChildren")
    public JsonField<Boolean> syncChildren() {
      return syncChildren;
    }

    /**
     * 创建时间
     */
    @JsonProperty("createTime")
    public JsonField<String> createTime() {
      return createTime;
    }

    /**
     * 数据集ID，配合 externalFileId 使用
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 外部文件ID，配合 datasetId 使用
     */
    @JsonProperty("externalFileId")
    public String externalFileId() {
      return externalFileId;
    }

    public static final class Builder {
      private JsonField<String> id = JsonField.ofMissing();
      private JsonField<String> parentId = JsonField.ofMissing();
      private JsonField<String> name = JsonField.ofMissing();
      private JsonField<List<DatasetTagInput>> tags = JsonField.ofMissing();
      private JsonField<Boolean> forbid = JsonField.ofMissing();
      private JsonField<Boolean> syncChildren = JsonField.ofMissing();
      private JsonField<String> createTime = JsonField.ofMissing();
      private String datasetId;
      private String externalFileId;

      private Builder() {}

      /**
       * 集合ID，与 datasetId+externalFileId 二选一
       */
      public Builder id(String value) {
        this.id = JsonField.ofNullable(value);
        return this;
      }

      public Builder idField(JsonField<String> field) {
        this.id = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder idNull() {
        this.id = JsonField.ofNull();
        return this;
      }

      public Builder omitId() {
        this.id = JsonField.ofMissing();
        return this;
      }

      /**
       * 父级目录ID
       */
      public Builder parentId(String value) {
        this.parentId = JsonField.ofNullable(value);
        return this;
      }

      public Builder parentIdField(JsonField<String> field) {
        this.parentId = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder parentIdNull() {
        this.parentId = JsonField.ofNull();
        return this;
      }

      public Builder omitParentId() {
        this.parentId = JsonField.ofMissing();
        return this;
      }

      /**
       * 集合名称
       */
      public Builder name(String value) {
        this.name = JsonField.ofNullable(value);
        return this;
      }

      public Builder nameField(JsonField<String> field) {
        this.name = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder nameNull() {
        this.name = JsonField.ofNull();
        return this;
      }

      public Builder omitName() {
        this.name = JsonField.ofMissing();
        return this;
      }

      /**
       * 标签列表（支持 String 旧格式 或 { tag, value } 新格式）
       */
      public Builder tags(List<DatasetTagInput> value) {
        this.tags = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
        return this;
      }

      public Builder tagsField(JsonField<List<DatasetTagInput>> field) {
        this.tags = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder tagsNull() {
        this.tags = JsonField.ofNull();
        return this;
      }

      public Builder omitTags() {
        this.tags = JsonField.ofMissing();
        return this;
      }

      /**
       * 是否禁用
       */
      public Builder forbid(Boolean value) {
        this.forbid = JsonField.ofNullable(value);
        return this;
      }

      public Builder forbidField(JsonField<Boolean> field) {
        this.forbid = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder forbidNull() {
        this.forbid = JsonField.ofNull();
        return this;
      }

      public Builder omitForbid() {
        this.forbid = JsonField.ofMissing();
        return this;
      }

      /**
       * 是否自动同步该 API 目录下的新增子级（仅 API 目录生效）
       */
      public Builder syncChildren(Boolean value) {
        this.syncChildren = JsonField.ofNullable(value);
        return this;
      }

      public Builder syncChildrenField(JsonField<Boolean> field) {
        this.syncChildren = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder syncChildrenNull() {
        this.syncChildren = JsonField.ofNull();
        return this;
      }

      public Builder omitSyncChildren() {
        this.syncChildren = JsonField.ofMissing();
        return this;
      }

      /**
       * 创建时间
       */
      public Builder createTime(String value) {
        this.createTime = JsonField.ofNullable(value);
        return this;
      }

      public Builder createTimeField(JsonField<String> field) {
        this.createTime = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder createTimeNull() {
        this.createTime = JsonField.ofNull();
        return this;
      }

      public Builder omitCreateTime() {
        this.createTime = JsonField.ofMissing();
        return this;
      }

      /**
       * 数据集ID，配合 externalFileId 使用
       */
      public Builder datasetId(String value) {
        this.datasetId = value;
        return this;
      }

      /**
       * 外部文件ID，配合 datasetId 使用
       */
      public Builder externalFileId(String value) {
        this.externalFileId = value;
        return this;
      }

      public ByExternalFile build() {
        return new ByExternalFile(this);
      }
    }
  }

  public static final class RawVariant implements DatasetsCollectionsUpdateParams {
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
