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
 * DatasetsDataUpdateParams represents request parameters for {@code datasets.data.update} (PUT /core/dataset/data/update).
 */
public final class DatasetsDataUpdateParams {
  @JsonProperty("dataId")
  private final String dataId;

  @JsonProperty("q")
  private final String q;

  @JsonProperty("a")
  private final JsonField<String> a;

  @JsonProperty("indexes")
  private final JsonField<List<DatasetsDataUpdateParamsIndexesItem>> indexes;

  @JsonProperty("imageId")
  private final JsonField<String> imageId;

  @JsonProperty("indexPrefix")
  private final JsonField<String> indexPrefix;

  @JsonProperty("title")
  private final JsonField<String> title;

  private DatasetsDataUpdateParams(Builder builder) {
    this.dataId = Objects.requireNonNull(builder.dataId, "dataId must not be null");
    this.q = Objects.requireNonNull(builder.q, "q must not be null");
    this.a = builder.a;
    this.indexes = builder.indexes;
    this.imageId = builder.imageId;
    this.indexPrefix = builder.indexPrefix;
    this.title = builder.title;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.dataId = this.dataId;
    b.q = this.q;
    b.a = this.a;
    b.indexes = this.indexes;
    b.imageId = this.imageId;
    b.indexPrefix = this.indexPrefix;
    b.title = this.title;
    return b;
  }

  /**
   * 数据 ID
   */
  @JsonProperty("dataId")
  public String dataId() {
    return dataId;
  }

  /**
   * 问题/主文本
   */
  @JsonProperty("q")
  public String q() {
    return q;
  }

  /**
   * 回答/补充文本
   */
  @JsonProperty("a")
  public JsonField<String> a() {
    return a;
  }

  /**
   * 向量索引列表
   */
  @JsonProperty("indexes")
  public JsonField<List<DatasetsDataUpdateParamsIndexesItem>> indexes() {
    return indexes;
  }

  /**
   * 图片 ID
   */
  @JsonProperty("imageId")
  public JsonField<String> imageId() {
    return imageId;
  }

  /**
   * 索引前缀标题
   */
  @JsonProperty("indexPrefix")
  public JsonField<String> indexPrefix() {
    return indexPrefix;
  }

  /**
   * 音视频分块章节标题（仅媒体集合生效，时间区间不可修改）
   */
  @JsonProperty("title")
  public JsonField<String> title() {
    return title;
  }

  public static final class Builder {
    private String dataId;
    private String q;
    private JsonField<String> a = JsonField.ofMissing();
    private JsonField<List<DatasetsDataUpdateParamsIndexesItem>> indexes = JsonField.ofMissing();
    private JsonField<String> imageId = JsonField.ofMissing();
    private JsonField<String> indexPrefix = JsonField.ofMissing();
    private JsonField<String> title = JsonField.ofMissing();

    private Builder() {}

    /**
     * 数据 ID
     */
    public Builder dataId(String value) {
      this.dataId = value;
      return this;
    }

    /**
     * 问题/主文本
     */
    public Builder q(String value) {
      this.q = value;
      return this;
    }

    /**
     * 回答/补充文本
     */
    public Builder a(String value) {
      this.a = JsonField.ofNullable(value);
      return this;
    }

    public Builder aField(JsonField<String> field) {
      this.a = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder aNull() {
      this.a = JsonField.ofNull();
      return this;
    }

    public Builder omitA() {
      this.a = JsonField.ofMissing();
      return this;
    }

    /**
     * 向量索引列表
     */
    public Builder indexes(List<DatasetsDataUpdateParamsIndexesItem> value) {
      this.indexes = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
      return this;
    }

    public Builder indexesField(JsonField<List<DatasetsDataUpdateParamsIndexesItem>> field) {
      this.indexes = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder indexesNull() {
      this.indexes = JsonField.ofNull();
      return this;
    }

    public Builder omitIndexes() {
      this.indexes = JsonField.ofMissing();
      return this;
    }

    /**
     * 图片 ID
     */
    public Builder imageId(String value) {
      this.imageId = JsonField.ofNullable(value);
      return this;
    }

    public Builder imageIdField(JsonField<String> field) {
      this.imageId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder imageIdNull() {
      this.imageId = JsonField.ofNull();
      return this;
    }

    public Builder omitImageId() {
      this.imageId = JsonField.ofMissing();
      return this;
    }

    /**
     * 索引前缀标题
     */
    public Builder indexPrefix(String value) {
      this.indexPrefix = JsonField.ofNullable(value);
      return this;
    }

    public Builder indexPrefixField(JsonField<String> field) {
      this.indexPrefix = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder indexPrefixNull() {
      this.indexPrefix = JsonField.ofNull();
      return this;
    }

    public Builder omitIndexPrefix() {
      this.indexPrefix = JsonField.ofMissing();
      return this;
    }

    /**
     * 音视频分块章节标题（仅媒体集合生效，时间区间不可修改）
     */
    public Builder title(String value) {
      this.title = JsonField.ofNullable(value);
      return this;
    }

    public Builder titleField(JsonField<String> field) {
      this.title = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder titleNull() {
      this.title = JsonField.ofNull();
      return this;
    }

    public Builder omitTitle() {
      this.title = JsonField.ofMissing();
      return this;
    }

    public DatasetsDataUpdateParams build() {
      return new DatasetsDataUpdateParams(this);
    }
  }

  public static final class DatasetsDataUpdateParamsIndexesItem {
    @JsonProperty("type")
    private final JsonField<String> type;

    @JsonProperty("text")
    private final String text;

    @JsonProperty("dataId")
    private final JsonField<String> dataId;

    private DatasetsDataUpdateParamsIndexesItem(Builder builder) {
      this.type = builder.type;
      this.text = Objects.requireNonNull(builder.text, "text must not be null");
      this.dataId = builder.dataId;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.type = this.type;
      b.text = this.text;
      b.dataId = this.dataId;
      return b;
    }

    /**
     * 索引类型, 外部接口不需要传，都 custom，其他 type 是系统自动生成的
     * Allowed values: "default", "imageEmbedding", "summary", "question", "image", "custom".
     */
    @JsonProperty("type")
    public JsonField<String> type() {
      return type;
    }

    /**
     * 默认就是索引的文本内容，特殊的：
     * imageEmbedding - 图片的 objectKey/url
     */
    @JsonProperty("text")
    public String text() {
      return text;
    }

    /**
     * 向量库里数据 ID（可选），可用于相同索引不重复创建，节省一次向量更新
     */
    @JsonProperty("dataId")
    public JsonField<String> dataId() {
      return dataId;
    }

    public static final class Builder {
      private JsonField<String> type = JsonField.ofMissing();
      private String text;
      private JsonField<String> dataId = JsonField.ofMissing();

      private Builder() {}

      /**
       * 索引类型, 外部接口不需要传，都 custom，其他 type 是系统自动生成的
       * Allowed values: "default", "imageEmbedding", "summary", "question", "image", "custom".
       */
      public Builder type(String value) {
        this.type = JsonField.ofNullable(value);
        return this;
      }

      public Builder typeField(JsonField<String> field) {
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
       * 默认就是索引的文本内容，特殊的：
       * imageEmbedding - 图片的 objectKey/url
       */
      public Builder text(String value) {
        this.text = value;
        return this;
      }

      /**
       * 向量库里数据 ID（可选），可用于相同索引不重复创建，节省一次向量更新
       */
      public Builder dataId(String value) {
        this.dataId = JsonField.ofNullable(value);
        return this;
      }

      public Builder dataIdField(JsonField<String> field) {
        this.dataId = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder dataIdNull() {
        this.dataId = JsonField.ofNull();
        return this;
      }

      public Builder omitDataId() {
        this.dataId = JsonField.ofMissing();
        return this;
      }

      public DatasetsDataUpdateParamsIndexesItem build() {
        return new DatasetsDataUpdateParamsIndexesItem(this);
      }
    }
  }
}
