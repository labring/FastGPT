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
 * DatasetsDataListParams represents request parameters for {@code datasets.data.list} (POST /core/dataset/data/v2/list).
 */
public final class DatasetsDataListParams {
  @JsonProperty("offset")
  private final JsonField<Long> offset;

  @JsonProperty("pageSize")
  private final JsonField<Long> pageSize;

  @JsonProperty("collectionId")
  private final String collectionId;

  @JsonProperty("searchText")
  private final JsonField<String> searchText;

  @JsonProperty("pageNum")
  private final JsonField<Long> pageNum;

  private DatasetsDataListParams(Builder builder) {
    this.offset = builder.offset;
    this.pageSize = builder.pageSize;
    this.collectionId = Objects.requireNonNull(builder.collectionId, "collectionId must not be null");
    this.searchText = builder.searchText;
    this.pageNum = builder.pageNum;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.offset = this.offset;
    b.pageSize = this.pageSize;
    b.collectionId = this.collectionId;
    b.searchText = this.searchText;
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
   * 集合 ID
   */
  @JsonProperty("collectionId")
  public String collectionId() {
    return collectionId;
  }

  /**
   * 搜索关键词，按 q/a 字段模糊匹配
   */
  @JsonProperty("searchText")
  public JsonField<String> searchText() {
    return searchText;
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
    private String collectionId;
    private JsonField<String> searchText = JsonField.ofMissing();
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
     * 集合 ID
     */
    public Builder collectionId(String value) {
      this.collectionId = value;
      return this;
    }

    /**
     * 搜索关键词，按 q/a 字段模糊匹配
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

    public DatasetsDataListParams build() {
      return new DatasetsDataListParams(this);
    }
  }
}
