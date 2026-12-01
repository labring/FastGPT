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
 * DatasetsCollectionsListParams represents request parameters for {@code datasets.collections.list} (POST /core/dataset/collection/listV2).
 */
public final class DatasetsCollectionsListParams {
  @JsonProperty("offset")
  private final JsonField<Long> offset;

  @JsonProperty("pageSize")
  private final JsonField<Long> pageSize;

  @JsonProperty("datasetId")
  private final String datasetId;

  @JsonProperty("parentId")
  private final JsonField<String> parentId;

  @JsonProperty("searchText")
  private final JsonField<String> searchText;

  @JsonProperty("selectFolder")
  private final JsonField<Boolean> selectFolder;

  @JsonProperty("tagFilters")
  private final JsonField<List<DatasetsCollectionsListParamsTagFiltersItem>> tagFilters;

  @JsonProperty("sortBy")
  private final JsonField<String> sortBy;

  @JsonProperty("sortOrder")
  private final JsonField<String> sortOrder;

  @JsonProperty("simple")
  private final JsonField<Boolean> simple;

  @JsonProperty("pageNum")
  private final JsonField<Long> pageNum;

  private DatasetsCollectionsListParams(Builder builder) {
    this.offset = builder.offset;
    this.pageSize = builder.pageSize;
    this.datasetId = Objects.requireNonNull(builder.datasetId, "datasetId must not be null");
    this.parentId = builder.parentId;
    this.searchText = builder.searchText;
    this.selectFolder = builder.selectFolder;
    this.tagFilters = builder.tagFilters;
    this.sortBy = builder.sortBy;
    this.sortOrder = builder.sortOrder;
    this.simple = builder.simple;
    this.pageNum = builder.pageNum;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.offset = this.offset;
    b.pageSize = this.pageSize;
    b.datasetId = this.datasetId;
    b.parentId = this.parentId;
    b.searchText = this.searchText;
    b.selectFolder = this.selectFolder;
    b.tagFilters = this.tagFilters;
    b.sortBy = this.sortBy;
    b.sortOrder = this.sortOrder;
    b.simple = this.simple;
    b.pageNum = this.pageNum;
    return b;
  }

  /**
   * 偏移量，从 0 开始
   */
  @JsonProperty("offset")
  public JsonField<Long> offset() {
    return offset;
  }

  /**
   * 每页条数，默认 20，最大 500，超出自动按 500 处理
   */
  @JsonProperty("pageSize")
  public JsonField<Long> pageSize() {
    return pageSize;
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
   * 搜索文本
   */
  @JsonProperty("searchText")
  public JsonField<String> searchText() {
    return searchText;
  }

  /**
   * 只返回文件夹
   */
  @JsonProperty("selectFolder")
  public JsonField<Boolean> selectFolder() {
    return selectFolder;
  }

  /**
   * 按标签值过滤。同一标签多值为 OR，不同标签为 AND
   */
  @JsonProperty("tagFilters")
  public JsonField<List<DatasetsCollectionsListParamsTagFiltersItem>> tagFilters() {
    return tagFilters;
  }

  /**
   * 排序字段，支持名称、创建时间和更新时间
   * Allowed values: "name", "createTime", "updateTime".
   */
  @JsonProperty("sortBy")
  public JsonField<String> sortBy() {
    return sortBy;
  }

  /**
   * 排序方向
   * Allowed values: "asc", "desc".
   */
  @JsonProperty("sortOrder")
  public JsonField<String> sortOrder() {
    return sortOrder;
  }

  /**
   * 简单模式（不统计数量）
   */
  @JsonProperty("simple")
  public JsonField<Boolean> simple() {
    return simple;
  }

  /**
   * 页码，从 1 开始；传入 offset 时忽略
   */
  @JsonProperty("pageNum")
  public JsonField<Long> pageNum() {
    return pageNum;
  }

  public static final class Builder {
    private JsonField<Long> offset = JsonField.ofMissing();
    private JsonField<Long> pageSize = JsonField.ofMissing();
    private String datasetId;
    private JsonField<String> parentId = JsonField.ofMissing();
    private JsonField<String> searchText = JsonField.ofMissing();
    private JsonField<Boolean> selectFolder = JsonField.ofMissing();
    private JsonField<List<DatasetsCollectionsListParamsTagFiltersItem>> tagFilters = JsonField.ofMissing();
    private JsonField<String> sortBy = JsonField.ofMissing();
    private JsonField<String> sortOrder = JsonField.ofMissing();
    private JsonField<Boolean> simple = JsonField.ofMissing();
    private JsonField<Long> pageNum = JsonField.ofMissing();

    private Builder() {}

    /**
     * 偏移量，从 0 开始
     */
    public Builder offset(Long value) {
      this.offset = JsonField.ofNullable(value);
      return this;
    }

    public Builder offset(int value) {
      this.offset = JsonField.of(Long.valueOf(value));
      return this;
    }

    public Builder offsetField(JsonField<Long> field) {
      this.offset = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder offsetNull() {
      this.offset = JsonField.ofNull();
      return this;
    }

    public Builder omitOffset() {
      this.offset = JsonField.ofMissing();
      return this;
    }

    /**
     * 每页条数，默认 20，最大 500，超出自动按 500 处理
     */
    public Builder pageSize(Long value) {
      this.pageSize = JsonField.ofNullable(value);
      return this;
    }

    public Builder pageSize(int value) {
      this.pageSize = JsonField.of(Long.valueOf(value));
      return this;
    }

    public Builder pageSizeField(JsonField<Long> field) {
      this.pageSize = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder pageSizeNull() {
      this.pageSize = JsonField.ofNull();
      return this;
    }

    public Builder omitPageSize() {
      this.pageSize = JsonField.ofMissing();
      return this;
    }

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
     * 搜索文本
     */
    public Builder searchText(String value) {
      this.searchText = JsonField.ofNullable(value);
      return this;
    }

    public Builder searchTextField(JsonField<String> field) {
      this.searchText = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder searchTextNull() {
      this.searchText = JsonField.ofNull();
      return this;
    }

    public Builder omitSearchText() {
      this.searchText = JsonField.ofMissing();
      return this;
    }

    /**
     * 只返回文件夹
     */
    public Builder selectFolder(Boolean value) {
      this.selectFolder = JsonField.ofNullable(value);
      return this;
    }

    public Builder selectFolderField(JsonField<Boolean> field) {
      this.selectFolder = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder selectFolderNull() {
      this.selectFolder = JsonField.ofNull();
      return this;
    }

    public Builder omitSelectFolder() {
      this.selectFolder = JsonField.ofMissing();
      return this;
    }

    /**
     * 按标签值过滤。同一标签多值为 OR，不同标签为 AND
     */
    public Builder tagFilters(List<DatasetsCollectionsListParamsTagFiltersItem> value) {
      this.tagFilters = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder tagFiltersField(JsonField<List<DatasetsCollectionsListParamsTagFiltersItem>> field) {
      this.tagFilters = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder tagFiltersNull() {
      this.tagFilters = JsonField.ofNull();
      return this;
    }

    public Builder omitTagFilters() {
      this.tagFilters = JsonField.ofMissing();
      return this;
    }

    /**
     * 排序字段，支持名称、创建时间和更新时间
     * Allowed values: "name", "createTime", "updateTime".
     */
    public Builder sortBy(String value) {
      this.sortBy = JsonField.ofNullable(value);
      return this;
    }

    public Builder sortByField(JsonField<String> field) {
      this.sortBy = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder sortByNull() {
      this.sortBy = JsonField.ofNull();
      return this;
    }

    public Builder omitSortBy() {
      this.sortBy = JsonField.ofMissing();
      return this;
    }

    /**
     * 排序方向
     * Allowed values: "asc", "desc".
     */
    public Builder sortOrder(String value) {
      this.sortOrder = JsonField.ofNullable(value);
      return this;
    }

    public Builder sortOrderField(JsonField<String> field) {
      this.sortOrder = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder sortOrderNull() {
      this.sortOrder = JsonField.ofNull();
      return this;
    }

    public Builder omitSortOrder() {
      this.sortOrder = JsonField.ofMissing();
      return this;
    }

    /**
     * 简单模式（不统计数量）
     */
    public Builder simple(Boolean value) {
      this.simple = JsonField.ofNullable(value);
      return this;
    }

    public Builder simpleField(JsonField<Boolean> field) {
      this.simple = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder simpleNull() {
      this.simple = JsonField.ofNull();
      return this;
    }

    public Builder omitSimple() {
      this.simple = JsonField.ofMissing();
      return this;
    }

    /**
     * 页码，从 1 开始；传入 offset 时忽略
     */
    public Builder pageNum(Long value) {
      this.pageNum = JsonField.ofNullable(value);
      return this;
    }

    public Builder pageNum(int value) {
      this.pageNum = JsonField.of(Long.valueOf(value));
      return this;
    }

    public Builder pageNumField(JsonField<Long> field) {
      this.pageNum = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder pageNumNull() {
      this.pageNum = JsonField.ofNull();
      return this;
    }

    public Builder omitPageNum() {
      this.pageNum = JsonField.ofMissing();
      return this;
    }

    public DatasetsCollectionsListParams build() {
      return new DatasetsCollectionsListParams(this);
    }
  }

  public static sealed interface DatasetsCollectionsListParamsTagFiltersItemValuesItem {

    static DatasetsCollectionsListParamsTagFiltersItemValuesItem ofVariant1(String value) {
      return new DatasetsCollectionsListParamsTagFiltersItemValuesItemValueVariant1(value);
    }

    static DatasetsCollectionsListParamsTagFiltersItemValuesItem ofVariant2(Double value) {
      return new DatasetsCollectionsListParamsTagFiltersItemValuesItemValueVariant2(value);
    }

    static DatasetsCollectionsListParamsTagFiltersItemValuesItem ofRaw(Object rawValue) {
      return new DatasetsCollectionsListParamsTagFiltersItemValuesItemRawVariant(rawValue);
    }

    public static final class DatasetsCollectionsListParamsTagFiltersItemValuesItemValueVariant1 implements DatasetsCollectionsListParamsTagFiltersItemValuesItem {
      private final String value;

      public DatasetsCollectionsListParamsTagFiltersItemValuesItemValueVariant1(String value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public String value() {
        return value;
      }
    }

    public static final class DatasetsCollectionsListParamsTagFiltersItemValuesItemValueVariant2 implements DatasetsCollectionsListParamsTagFiltersItemValuesItem {
      private final Double value;

      public DatasetsCollectionsListParamsTagFiltersItemValuesItemValueVariant2(Double value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public Double value() {
        return value;
      }
    }

    public static final class DatasetsCollectionsListParamsTagFiltersItemValuesItemRawVariant implements DatasetsCollectionsListParamsTagFiltersItemValuesItem {
      private final Object value;

      public DatasetsCollectionsListParamsTagFiltersItemValuesItemRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  public static final class DatasetsCollectionsListParamsTagFiltersItem {
    @JsonProperty("tagId")
    private final String tagId;

    @JsonProperty("values")
    private final List<DatasetsCollectionsListParamsTagFiltersItemValuesItem> values;

    private DatasetsCollectionsListParamsTagFiltersItem(Builder builder) {
      this.tagId = Objects.requireNonNull(builder.tagId, "tagId must not be null");
      this.values = Objects.requireNonNull(builder.values, "values must not be null");
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.tagId = this.tagId;
      b.values = this.values;
      return b;
    }

    /**
     * 标签 ID
     */
    @JsonProperty("tagId")
    public String tagId() {
      return tagId;
    }

    /**
     * 选中的标签值。文本/选项为字符串，数字为数值，日期为 UTC 毫秒时间戳。同一标签多值为 OR
     */
    @JsonProperty("values")
    public List<DatasetsCollectionsListParamsTagFiltersItemValuesItem> values() {
      return values;
    }

    public static final class Builder {
      private String tagId;
      private List<DatasetsCollectionsListParamsTagFiltersItemValuesItem> values;

      private Builder() {}

      /**
       * 标签 ID
       */
      public Builder tagId(String value) {
        this.tagId = value;
        return this;
      }

      /**
       * 选中的标签值。文本/选项为字符串，数字为数值，日期为 UTC 毫秒时间戳。同一标签多值为 OR
       */
      public Builder values(List<DatasetsCollectionsListParamsTagFiltersItemValuesItem> value) {
        this.values = value == null ? null : List.copyOf(value);
        return this;
      }

      public DatasetsCollectionsListParamsTagFiltersItem build() {
        return new DatasetsCollectionsListParamsTagFiltersItem(this);
      }
    }
  }
}
