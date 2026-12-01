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
 * DatasetsListParams represents request parameters for {@code datasets.list} (POST /core/dataset/listV2).
 */
public final class DatasetsListParams {
  @JsonProperty("datasetIds")
  private final JsonField<List<String>> datasetIds;

  @JsonProperty("type")
  private final JsonField<DatasetsListParamsType> type;

  @JsonProperty("searchKey")
  private final JsonField<String> searchKey;

  @JsonProperty("sort")
  private final JsonField<String> sort;

  @JsonProperty("tmbIds")
  private final JsonField<List<String>> tmbIds;

  @JsonProperty("withAppCount")
  private final JsonField<Boolean> withAppCount;

  @JsonProperty("withFileCount")
  private final JsonField<Boolean> withFileCount;

  @JsonProperty("offset")
  private final JsonField<Long> offset;

  @JsonProperty("pageSize")
  private final JsonField<Long> pageSize;

  @JsonProperty("parentId")
  private final JsonField<String> parentId;

  @JsonProperty("pageNum")
  private final JsonField<Long> pageNum;

  private DatasetsListParams(Builder builder) {
    this.datasetIds = builder.datasetIds;
    this.type = builder.type;
    this.searchKey = builder.searchKey;
    this.sort = builder.sort;
    this.tmbIds = builder.tmbIds;
    this.withAppCount = builder.withAppCount;
    this.withFileCount = builder.withFileCount;
    this.offset = builder.offset;
    this.pageSize = builder.pageSize;
    this.parentId = builder.parentId;
    this.pageNum = builder.pageNum;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.datasetIds = this.datasetIds;
    b.type = this.type;
    b.searchKey = this.searchKey;
    b.sort = this.sort;
    b.tmbIds = this.tmbIds;
    b.withAppCount = this.withAppCount;
    b.withFileCount = this.withFileCount;
    b.offset = this.offset;
    b.pageSize = this.pageSize;
    b.parentId = this.parentId;
    b.pageNum = this.pageNum;
    return b;
  }

  /**
   * 按知识库或文件夹 ID 精确查询，最多 500 个；优先匹配该分支，解析时过滤 parentId 和分页参数，保留公共筛选字段
   */
  @JsonProperty("datasetIds")
  public JsonField<List<String>> datasetIds() {
    return datasetIds;
  }

  /**
   * 知识库类型筛选
   */
  @JsonProperty("type")
  public JsonField<DatasetsListParamsType> type() {
    return type;
  }

  /**
   * 搜索关键词,按名称和简介模糊匹配
   */
  @JsonProperty("searchKey")
  public JsonField<String> searchKey() {
    return searchKey;
  }

  /**
   * 列表排序，缺省按最近修改倒序
   * Allowed values: "updateTimeDesc", "createTimeDesc", "createTimeAsc".
   */
  @JsonProperty("sort")
  public JsonField<String> sort() {
    return sort;
  }

  /**
   * 按创建者筛选；空数组返回空列表
   */
  @JsonProperty("tmbIds")
  public JsonField<List<String>> tmbIds() {
    return tmbIds;
  }

  /**
   * 是否返回被正式应用引用的数量；默认不统计，仅非文件夹资源的 Owner 可查看
   */
  @JsonProperty("withAppCount")
  public JsonField<Boolean> withAppCount() {
    return withAppCount;
  }

  /**
   * 是否计算并返回知识库文件总数，默认不计算；统计所有层级的非目录集合，不按文件权限过滤
   */
  @JsonProperty("withFileCount")
  public JsonField<Boolean> withFileCount() {
    return withFileCount;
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
   * 父级文件夹 ID；null 或空字符串表示根目录；搜索时限定在指定目录及其子树，不传则搜索全部可读知识库
   */
  @JsonProperty("parentId")
  public JsonField<String> parentId() {
    return parentId;
  }

  /**
   * 页码，从 1 开始；传入 offset 时忽略
   */
  @JsonProperty("pageNum")
  public JsonField<Long> pageNum() {
    return pageNum;
  }

  public static final class Builder {
    private JsonField<List<String>> datasetIds = JsonField.ofMissing();
    private JsonField<DatasetsListParamsType> type = JsonField.ofMissing();
    private JsonField<String> searchKey = JsonField.ofMissing();
    private JsonField<String> sort = JsonField.ofMissing();
    private JsonField<List<String>> tmbIds = JsonField.ofMissing();
    private JsonField<Boolean> withAppCount = JsonField.ofMissing();
    private JsonField<Boolean> withFileCount = JsonField.ofMissing();
    private JsonField<Long> offset = JsonField.ofMissing();
    private JsonField<Long> pageSize = JsonField.ofMissing();
    private JsonField<String> parentId = JsonField.ofMissing();
    private JsonField<Long> pageNum = JsonField.ofMissing();

    private Builder() {}

    /**
     * 按知识库或文件夹 ID 精确查询，最多 500 个；优先匹配该分支，解析时过滤 parentId 和分页参数，保留公共筛选字段
     */
    public Builder datasetIds(List<String> value) {
      this.datasetIds = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder datasetIdsField(JsonField<List<String>> field) {
      this.datasetIds = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder datasetIdsNull() {
      this.datasetIds = JsonField.ofNull();
      return this;
    }

    public Builder omitDatasetIds() {
      this.datasetIds = JsonField.ofMissing();
      return this;
    }

    /**
     * 知识库类型筛选
     */
    public Builder type(DatasetsListParamsType value) {
      this.type = JsonField.ofNullable(value);
      return this;
    }

    public Builder typeField(JsonField<DatasetsListParamsType> field) {
      this.type = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder typeNull() {
      this.type = JsonField.ofNull();
      return this;
    }

    public Builder omitType() {
      this.type = JsonField.ofMissing();
      return this;
    }

    /**
     * 搜索关键词,按名称和简介模糊匹配
     */
    public Builder searchKey(String value) {
      this.searchKey = JsonField.ofNullable(value);
      return this;
    }

    public Builder searchKeyField(JsonField<String> field) {
      this.searchKey = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder searchKeyNull() {
      this.searchKey = JsonField.ofNull();
      return this;
    }

    public Builder omitSearchKey() {
      this.searchKey = JsonField.ofMissing();
      return this;
    }

    /**
     * 列表排序，缺省按最近修改倒序
     * Allowed values: "updateTimeDesc", "createTimeDesc", "createTimeAsc".
     */
    public Builder sort(String value) {
      this.sort = JsonField.ofNullable(value);
      return this;
    }

    public Builder sortField(JsonField<String> field) {
      this.sort = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder sortNull() {
      this.sort = JsonField.ofNull();
      return this;
    }

    public Builder omitSort() {
      this.sort = JsonField.ofMissing();
      return this;
    }

    /**
     * 按创建者筛选；空数组返回空列表
     */
    public Builder tmbIds(List<String> value) {
      this.tmbIds = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder tmbIdsField(JsonField<List<String>> field) {
      this.tmbIds = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder tmbIdsNull() {
      this.tmbIds = JsonField.ofNull();
      return this;
    }

    public Builder omitTmbIds() {
      this.tmbIds = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否返回被正式应用引用的数量；默认不统计，仅非文件夹资源的 Owner 可查看
     */
    public Builder withAppCount(Boolean value) {
      this.withAppCount = JsonField.ofNullable(value);
      return this;
    }

    public Builder withAppCountField(JsonField<Boolean> field) {
      this.withAppCount = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder withAppCountNull() {
      this.withAppCount = JsonField.ofNull();
      return this;
    }

    public Builder omitWithAppCount() {
      this.withAppCount = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否计算并返回知识库文件总数，默认不计算；统计所有层级的非目录集合，不按文件权限过滤
     */
    public Builder withFileCount(Boolean value) {
      this.withFileCount = JsonField.ofNullable(value);
      return this;
    }

    public Builder withFileCountField(JsonField<Boolean> field) {
      this.withFileCount = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder withFileCountNull() {
      this.withFileCount = JsonField.ofNull();
      return this;
    }

    public Builder omitWithFileCount() {
      this.withFileCount = JsonField.ofMissing();
      return this;
    }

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
     * 父级文件夹 ID；null 或空字符串表示根目录；搜索时限定在指定目录及其子树，不传则搜索全部可读知识库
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

    public DatasetsListParams build() {
      return new DatasetsListParams(this);
    }
  }

  public static sealed interface DatasetsListParamsType {

    static DatasetsListParamsType ofVariant1(String value) {
      return new DatasetsListParamsTypeValueVariant1(value);
    }

    static DatasetsListParamsType ofVariant2(List<String> value) {
      return new DatasetsListParamsTypeValueVariant2(value);
    }

    static DatasetsListParamsType ofRaw(Object rawValue) {
      return new DatasetsListParamsTypeRawVariant(rawValue);
    }

    public static final class DatasetsListParamsTypeValueVariant1 implements DatasetsListParamsType {
      private final String value;

      public DatasetsListParamsTypeValueVariant1(String value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public String value() {
        return value;
      }
    }

    public static final class DatasetsListParamsTypeValueVariant2 implements DatasetsListParamsType {
      private final List<String> value;

      public DatasetsListParamsTypeValueVariant2(List<String> value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public List<String> value() {
        return value;
      }
    }

    public static final class DatasetsListParamsTypeRawVariant implements DatasetsListParamsType {
      private final Object value;

      public DatasetsListParamsTypeRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }
}
