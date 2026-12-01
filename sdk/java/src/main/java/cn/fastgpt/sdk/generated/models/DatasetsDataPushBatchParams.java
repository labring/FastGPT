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
 * DatasetsDataPushBatchParams represents request parameters for {@code datasets.data.pushBatch} (POST /core/dataset/data/pushData).
 */
public final class DatasetsDataPushBatchParams {
  @JsonProperty("collectionId")
  private final String collectionId;

  @JsonProperty("data")
  private final List<DatasetsDataPushBatchParamsDataItem> data;

  @JsonProperty("trainingType")
  private final JsonField<String> trainingType;

  @JsonProperty("indexSize")
  private final JsonField<Double> indexSize;

  @JsonProperty("autoIndexes")
  private final JsonField<Boolean> autoIndexes;

  @JsonProperty("imageIndex")
  private final JsonField<Boolean> imageIndex;

  @JsonProperty("prompt")
  private final JsonField<String> prompt;

  @JsonProperty("billId")
  private final JsonField<String> billId;

  @Deprecated
  @JsonProperty("trainingMode")
  private final JsonField<String> trainingMode;

  private DatasetsDataPushBatchParams(Builder builder) {
    this.collectionId = Objects.requireNonNull(builder.collectionId, "collectionId must not be null");
    this.data = Objects.requireNonNull(builder.data, "data must not be null");
    this.trainingType = builder.trainingType;
    this.indexSize = builder.indexSize;
    this.autoIndexes = builder.autoIndexes;
    this.imageIndex = builder.imageIndex;
    this.prompt = builder.prompt;
    this.billId = builder.billId;
    this.trainingMode = builder.trainingMode;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.collectionId = this.collectionId;
    b.data = this.data;
    b.trainingType = this.trainingType;
    b.indexSize = this.indexSize;
    b.autoIndexes = this.autoIndexes;
    b.imageIndex = this.imageIndex;
    b.prompt = this.prompt;
    b.billId = this.billId;
    b.trainingMode = this.trainingMode;
    return b;
  }

  /**
   * 集合 ID
   */
  @JsonProperty("collectionId")
  public String collectionId() {
    return collectionId;
  }

  /**
   * 数据列表，最多 200 条；q/a 中内嵌 Base64 图片会转存为私有对象，保留传入分块边界
   */
  @JsonProperty("data")
  public List<DatasetsDataPushBatchParamsDataItem> data() {
    return data;
  }

  /**
   * 训练类型
   * Allowed values: "chunk", "qa", "imageParse", "backup", "template", "auto".
   */
  @JsonProperty("trainingType")
  public JsonField<String> trainingType() {
    return trainingType;
  }

  /**
   * 索引大小限制
   */
  @JsonProperty("indexSize")
  public JsonField<Double> indexSize() {
    return indexSize;
  }

  /**
   * 是否自动生成索引
   */
  @JsonProperty("autoIndexes")
  public JsonField<Boolean> autoIndexes() {
    return autoIndexes;
  }

  /**
   * 是否生成图片索引
   */
  @JsonProperty("imageIndex")
  public JsonField<Boolean> imageIndex() {
    return imageIndex;
  }

  /**
   * 自定义提示词
   */
  @JsonProperty("prompt")
  public JsonField<String> prompt() {
    return prompt;
  }

  /**
   * 可选的训练账单 ID；不传时自动创建
   */
  @JsonProperty("billId")
  public JsonField<String> billId() {
    return billId;
  }

  /**
   * 训练类型
   * Allowed values: "chunk", "qa", "imageParse", "backup", "template", "auto".
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("trainingMode")
  public JsonField<String> trainingMode() {
    return trainingMode;
  }

  public static final class Builder {
    private String collectionId;
    private List<DatasetsDataPushBatchParamsDataItem> data;
    private JsonField<String> trainingType = JsonField.ofMissing();
    private JsonField<Double> indexSize = JsonField.ofMissing();
    private JsonField<Boolean> autoIndexes = JsonField.ofMissing();
    private JsonField<Boolean> imageIndex = JsonField.ofMissing();
    private JsonField<String> prompt = JsonField.ofMissing();
    private JsonField<String> billId = JsonField.ofMissing();
    private JsonField<String> trainingMode = JsonField.ofMissing();

    private Builder() {}

    /**
     * 集合 ID
     */
    public Builder collectionId(String value) {
      this.collectionId = value;
      return this;
    }

    /**
     * 数据列表，最多 200 条；q/a 中内嵌 Base64 图片会转存为私有对象，保留传入分块边界
     */
    public Builder data(List<DatasetsDataPushBatchParamsDataItem> value) {
      this.data = value == null ? null : List.copyOf(value);
      return this;
    }

    /**
     * 训练类型
     * Allowed values: "chunk", "qa", "imageParse", "backup", "template", "auto".
     */
    public Builder trainingType(String value) {
      this.trainingType = JsonField.ofNullable(value);
      return this;
    }

    public Builder trainingTypeField(JsonField<String> field) {
      this.trainingType = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder trainingTypeNull() {
      this.trainingType = JsonField.ofNull();
      return this;
    }

    public Builder omitTrainingType() {
      this.trainingType = JsonField.ofMissing();
      return this;
    }

    /**
     * 索引大小限制
     */
    public Builder indexSize(Double value) {
      this.indexSize = JsonField.ofNullable(value);
      return this;
    }

    public Builder indexSizeField(JsonField<Double> field) {
      this.indexSize = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder indexSizeNull() {
      this.indexSize = JsonField.ofNull();
      return this;
    }

    public Builder omitIndexSize() {
      this.indexSize = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否自动生成索引
     */
    public Builder autoIndexes(Boolean value) {
      this.autoIndexes = JsonField.ofNullable(value);
      return this;
    }

    public Builder autoIndexesField(JsonField<Boolean> field) {
      this.autoIndexes = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder autoIndexesNull() {
      this.autoIndexes = JsonField.ofNull();
      return this;
    }

    public Builder omitAutoIndexes() {
      this.autoIndexes = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否生成图片索引
     */
    public Builder imageIndex(Boolean value) {
      this.imageIndex = JsonField.ofNullable(value);
      return this;
    }

    public Builder imageIndexField(JsonField<Boolean> field) {
      this.imageIndex = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder imageIndexNull() {
      this.imageIndex = JsonField.ofNull();
      return this;
    }

    public Builder omitImageIndex() {
      this.imageIndex = JsonField.ofMissing();
      return this;
    }

    /**
     * 自定义提示词
     */
    public Builder prompt(String value) {
      this.prompt = JsonField.ofNullable(value);
      return this;
    }

    public Builder promptField(JsonField<String> field) {
      this.prompt = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder promptNull() {
      this.prompt = JsonField.ofNull();
      return this;
    }

    public Builder omitPrompt() {
      this.prompt = JsonField.ofMissing();
      return this;
    }

    /**
     * 可选的训练账单 ID；不传时自动创建
     */
    public Builder billId(String value) {
      this.billId = JsonField.ofNullable(value);
      return this;
    }

    public Builder billIdField(JsonField<String> field) {
      this.billId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder billIdNull() {
      this.billId = JsonField.ofNull();
      return this;
    }

    public Builder omitBillId() {
      this.billId = JsonField.ofMissing();
      return this;
    }

    /**
     * 训练类型
     * Allowed values: "chunk", "qa", "imageParse", "backup", "template", "auto".
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    public Builder trainingMode(String value) {
      this.trainingMode = JsonField.ofNullable(value);
      return this;
    }

    @Deprecated
    public Builder trainingModeField(JsonField<String> field) {
      this.trainingMode = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    @Deprecated
    public Builder trainingModeNull() {
      this.trainingMode = JsonField.ofNull();
      return this;
    }

    @Deprecated
    public Builder omitTrainingMode() {
      this.trainingMode = JsonField.ofMissing();
      return this;
    }

    public DatasetsDataPushBatchParams build() {
      return new DatasetsDataPushBatchParams(this);
    }
  }

  public static final class DatasetsDataPushBatchParamsDataItemIndexesItem {
    @JsonProperty("type")
    private final JsonField<String> type;

    @JsonProperty("text")
    private final String text;

    private DatasetsDataPushBatchParamsDataItemIndexesItem(Builder builder) {
      this.type = builder.type;
      this.text = Objects.requireNonNull(builder.text, "text must not be null");
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.type = this.type;
      b.text = this.text;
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

    public static final class Builder {
      private JsonField<String> type = JsonField.ofMissing();
      private String text;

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

      public DatasetsDataPushBatchParamsDataItemIndexesItem build() {
        return new DatasetsDataPushBatchParamsDataItemIndexesItem(this);
      }
    }
  }

  public static final class DatasetsDataPushBatchParamsDataItem {
    @JsonProperty("q")
    private final JsonField<String> q;

    @JsonProperty("a")
    private final JsonField<String> a;

    @JsonProperty("imageId")
    private final JsonField<String> imageId;

    @JsonProperty("chunkIndex")
    private final JsonField<Double> chunkIndex;

    @JsonProperty("indexes")
    private final JsonField<List<DatasetsDataPushBatchParamsDataItemIndexesItem>> indexes;

    @JsonProperty("metadata")
    private final JsonField<Map<String, Object>> metadata;

    private DatasetsDataPushBatchParamsDataItem(Builder builder) {
      this.q = builder.q;
      this.a = builder.a;
      this.imageId = builder.imageId;
      this.chunkIndex = builder.chunkIndex;
      this.indexes = builder.indexes;
      this.metadata = builder.metadata;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.q = this.q;
      b.a = this.a;
      b.imageId = this.imageId;
      b.chunkIndex = this.chunkIndex;
      b.indexes = this.indexes;
      b.metadata = this.metadata;
      return b;
    }

    /**
     * 问题/主文本；内嵌 Base64 图片会转存为所属集合的私有图片对象（每条数据 q+a 最多 3 张，单图解码上限 10MB）
     */
    @JsonProperty("q")
    public JsonField<String> q() {
      return q;
    }

    /**
     * 回答/补充文本；内嵌 Base64 图片会转存为所属集合的私有图片对象（每条数据 q+a 最多 3 张，单图解码上限 10MB）
     */
    @JsonProperty("a")
    public JsonField<String> a() {
      return a;
    }

    /**
     * 图片 ID
     */
    @JsonProperty("imageId")
    public JsonField<String> imageId() {
      return imageId;
    }

    /**
     * 块索引
     */
    @JsonProperty("chunkIndex")
    public JsonField<Double> chunkIndex() {
      return chunkIndex;
    }

    /**
     * 额外向量索引
     */
    @JsonProperty("indexes")
    public JsonField<List<DatasetsDataPushBatchParamsDataItemIndexesItem>> indexes() {
      return indexes;
    }

    /**
     * 自定义元数据
     */
    @JsonProperty("metadata")
    public JsonField<Map<String, Object>> metadata() {
      return metadata;
    }

    public static final class Builder {
      private JsonField<String> q = JsonField.ofMissing();
      private JsonField<String> a = JsonField.ofMissing();
      private JsonField<String> imageId = JsonField.ofMissing();
      private JsonField<Double> chunkIndex = JsonField.ofMissing();
      private JsonField<List<DatasetsDataPushBatchParamsDataItemIndexesItem>> indexes = JsonField.ofMissing();
      private JsonField<Map<String, Object>> metadata = JsonField.ofMissing();

      private Builder() {}

      /**
       * 问题/主文本；内嵌 Base64 图片会转存为所属集合的私有图片对象（每条数据 q+a 最多 3 张，单图解码上限 10MB）
       */
      public Builder q(String value) {
        this.q = JsonField.ofNullable(value);
        return this;
      }

      public Builder qField(JsonField<String> field) {
        this.q = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder qNull() {
        this.q = JsonField.ofNull();
        return this;
      }

      public Builder omitQ() {
        this.q = JsonField.ofMissing();
        return this;
      }

      /**
       * 回答/补充文本；内嵌 Base64 图片会转存为所属集合的私有图片对象（每条数据 q+a 最多 3 张，单图解码上限 10MB）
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
       * 块索引
       */
      public Builder chunkIndex(Double value) {
        this.chunkIndex = JsonField.ofNullable(value);
        return this;
      }

      public Builder chunkIndexField(JsonField<Double> field) {
        this.chunkIndex = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder chunkIndexNull() {
        this.chunkIndex = JsonField.ofNull();
        return this;
      }

      public Builder omitChunkIndex() {
        this.chunkIndex = JsonField.ofMissing();
        return this;
      }

      /**
       * 额外向量索引
       */
      public Builder indexes(List<DatasetsDataPushBatchParamsDataItemIndexesItem> value) {
        this.indexes = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
        return this;
      }

      public Builder indexesField(JsonField<List<DatasetsDataPushBatchParamsDataItemIndexesItem>> field) {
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
       * 自定义元数据
       */
      public Builder metadata(Map<String, Object> value) {
        this.metadata = value == null ? JsonField.ofNull() : JsonField.of(Collections.unmodifiableMap(new LinkedHashMap<>(value)));
        return this;
      }

      public Builder metadataField(JsonField<Map<String, Object>> field) {
        this.metadata = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder metadataNull() {
        this.metadata = JsonField.ofNull();
        return this;
      }

      public Builder omitMetadata() {
        this.metadata = JsonField.ofMissing();
        return this;
      }

      public DatasetsDataPushBatchParamsDataItem build() {
        return new DatasetsDataPushBatchParamsDataItem(this);
      }
    }
  }
}
