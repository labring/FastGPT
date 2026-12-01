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
 * DatasetsCollectionsCreateParams represents request parameters for {@code datasets.collections.create} (POST /core/dataset/collection/create).
 */
public final class DatasetsCollectionsCreateParams {
  @JsonProperty("datasetId")
  private final String datasetId;

  @JsonProperty("parentId")
  private final JsonField<String> parentId;

  @JsonProperty("name")
  private final String name;

  @JsonProperty("type")
  private final String type;

  @JsonProperty("tags")
  private final JsonField<List<DatasetTagInput>> tags;

  @JsonProperty("inheritPermission")
  private final JsonField<Boolean> inheritPermission;

  private DatasetsCollectionsCreateParams(Builder builder) {
    this.datasetId = Objects.requireNonNull(builder.datasetId, "datasetId must not be null");
    this.parentId = builder.parentId;
    this.name = Objects.requireNonNull(builder.name, "name must not be null");
    this.type = Objects.requireNonNull(builder.type, "type must not be null");
    this.tags = builder.tags;
    this.inheritPermission = builder.inheritPermission;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.datasetId = this.datasetId;
    b.parentId = this.parentId;
    b.name = this.name;
    b.type = this.type;
    b.tags = this.tags;
    b.inheritPermission = this.inheritPermission;
    return b;
  }

  /**
   * 数据集 ID
   */
  @JsonProperty("datasetId")
  public String datasetId() {
    return datasetId;
  }

  /**
   * 父级目录 ID
   */
  @JsonProperty("parentId")
  public JsonField<String> parentId() {
    return parentId;
  }

  /**
   * 集合名称
   */
  @JsonProperty("name")
  public String name() {
    return name;
  }

  /**
   * 集合类型（folder: 文件夹，virtual: 手动集合）
   * Allowed values: "folder", "virtual".
   */
  @JsonProperty("type")
  public String type() {
    return type;
  }

  /**
   * 标签列表。字符串元素为旧格式标签名（按名称归并到 default_tag array 标签）；对象元素为 { tag: 标签名, value: 标签值 }，按标签名解析
   */
  @JsonProperty("tags")
  public JsonField<List<DatasetTagInput>> tags() {
    return tags;
  }

  /**
   * 是否继承父级权限（默认 true），仅对文件夹（type=folder）生效，仅供 sangfor 使用（FastGPT UI 未使用）：true = 继承父级（根 folder 继承 dataset）；false = 独立创建，仅写 owner 权限快照、不合并父级权限，父级后续权限变更也不再传播到该节点；传 false 时所属知识库必须已启用文件级权限，否则返回 collectionPermissionDisabled
   */
  @JsonProperty("inheritPermission")
  public JsonField<Boolean> inheritPermission() {
    return inheritPermission;
  }

  public static final class Builder {
    private String datasetId;
    private JsonField<String> parentId = JsonField.ofMissing();
    private String name;
    private String type;
    private JsonField<List<DatasetTagInput>> tags = JsonField.ofMissing();
    private JsonField<Boolean> inheritPermission = JsonField.ofMissing();

    private Builder() {}

    /**
     * 数据集 ID
     */
    public Builder datasetId(String value) {
      this.datasetId = value;
      return this;
    }

    /**
     * 父级目录 ID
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
      this.name = value;
      return this;
    }

    /**
     * 集合类型（folder: 文件夹，virtual: 手动集合）
     * Allowed values: "folder", "virtual".
     */
    public Builder type(String value) {
      this.type = value;
      return this;
    }

    /**
     * 标签列表。字符串元素为旧格式标签名（按名称归并到 default_tag array 标签）；对象元素为 { tag: 标签名, value: 标签值 }，按标签名解析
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
     * 是否继承父级权限（默认 true），仅对文件夹（type=folder）生效，仅供 sangfor 使用（FastGPT UI 未使用）：true = 继承父级（根 folder 继承 dataset）；false = 独立创建，仅写 owner 权限快照、不合并父级权限，父级后续权限变更也不再传播到该节点；传 false 时所属知识库必须已启用文件级权限，否则返回 collectionPermissionDisabled
     */
    public Builder inheritPermission(Boolean value) {
      this.inheritPermission = JsonField.ofNullable(value);
      return this;
    }

    public Builder inheritPermissionField(JsonField<Boolean> field) {
      this.inheritPermission = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder inheritPermissionNull() {
      this.inheritPermission = JsonField.ofNull();
      return this;
    }

    public Builder omitInheritPermission() {
      this.inheritPermission = JsonField.ofMissing();
      return this;
    }

    public DatasetsCollectionsCreateParams build() {
      return new DatasetsCollectionsCreateParams(this);
    }
  }
}
