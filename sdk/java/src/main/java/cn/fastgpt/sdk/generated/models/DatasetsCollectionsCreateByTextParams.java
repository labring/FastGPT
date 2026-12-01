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
 * DatasetsCollectionsCreateByTextParams represents request parameters for {@code datasets.collections.createByText} (POST /core/dataset/collection/create/text).
 */
public final class DatasetsCollectionsCreateByTextParams {
  @JsonProperty("trainingType")
  private final JsonField<String> trainingType;

  @JsonProperty("chunkTriggerType")
  private final JsonField<String> chunkTriggerType;

  @JsonProperty("chunkTriggerMinSize")
  private final JsonField<Double> chunkTriggerMinSize;

  @JsonProperty("dataEnhanceCollectionName")
  private final JsonField<Boolean> dataEnhanceCollectionName;

  @JsonProperty("imageIndex")
  private final JsonField<Boolean> imageIndex;

  @JsonProperty("autoIndexes")
  private final JsonField<Boolean> autoIndexes;

  @JsonProperty("indexPrefixTitle")
  private final JsonField<Boolean> indexPrefixTitle;

  @JsonProperty("chunkSettingMode")
  private final JsonField<String> chunkSettingMode;

  @JsonProperty("chunkSplitMode")
  private final JsonField<String> chunkSplitMode;

  @JsonProperty("paragraphChunkAIMode")
  private final JsonField<String> paragraphChunkAiMode;

  @JsonProperty("paragraphChunkDeep")
  private final JsonField<Double> paragraphChunkDeep;

  @JsonProperty("paragraphChunkMinSize")
  private final JsonField<Double> paragraphChunkMinSize;

  @JsonProperty("chunkSize")
  private final JsonField<Double> chunkSize;

  @JsonProperty("chunkSplitter")
  private final JsonField<String> chunkSplitter;

  @JsonProperty("indexSize")
  private final JsonField<Double> indexSize;

  @JsonProperty("qaPrompt")
  private final JsonField<String> qaPrompt;

  @JsonProperty("parentId")
  private final JsonField<String> parentId;

  @JsonProperty("metadata")
  private final JsonField<Map<String, Object>> metadata;

  @JsonProperty("customPdfParse")
  private final JsonField<Boolean> customPdfParse;

  @JsonProperty("datasetId")
  private final String datasetId;

  @JsonProperty("tags")
  private final JsonField<List<DatasetTagInput>> tags;

  @JsonProperty("name")
  private final String name;

  @JsonProperty("text")
  private final String text;

  private DatasetsCollectionsCreateByTextParams(Builder builder) {
    this.trainingType = builder.trainingType;
    this.chunkTriggerType = builder.chunkTriggerType;
    this.chunkTriggerMinSize = builder.chunkTriggerMinSize;
    this.dataEnhanceCollectionName = builder.dataEnhanceCollectionName;
    this.imageIndex = builder.imageIndex;
    this.autoIndexes = builder.autoIndexes;
    this.indexPrefixTitle = builder.indexPrefixTitle;
    this.chunkSettingMode = builder.chunkSettingMode;
    this.chunkSplitMode = builder.chunkSplitMode;
    this.paragraphChunkAiMode = builder.paragraphChunkAiMode;
    this.paragraphChunkDeep = builder.paragraphChunkDeep;
    this.paragraphChunkMinSize = builder.paragraphChunkMinSize;
    this.chunkSize = builder.chunkSize;
    this.chunkSplitter = builder.chunkSplitter;
    this.indexSize = builder.indexSize;
    this.qaPrompt = builder.qaPrompt;
    this.parentId = builder.parentId;
    this.metadata = builder.metadata;
    this.customPdfParse = builder.customPdfParse;
    this.datasetId = Objects.requireNonNull(builder.datasetId, "datasetId must not be null");
    this.tags = builder.tags;
    this.name = Objects.requireNonNull(builder.name, "name must not be null");
    this.text = Objects.requireNonNull(builder.text, "text must not be null");
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.trainingType = this.trainingType;
    b.chunkTriggerType = this.chunkTriggerType;
    b.chunkTriggerMinSize = this.chunkTriggerMinSize;
    b.dataEnhanceCollectionName = this.dataEnhanceCollectionName;
    b.imageIndex = this.imageIndex;
    b.autoIndexes = this.autoIndexes;
    b.indexPrefixTitle = this.indexPrefixTitle;
    b.chunkSettingMode = this.chunkSettingMode;
    b.chunkSplitMode = this.chunkSplitMode;
    b.paragraphChunkAiMode = this.paragraphChunkAiMode;
    b.paragraphChunkDeep = this.paragraphChunkDeep;
    b.paragraphChunkMinSize = this.paragraphChunkMinSize;
    b.chunkSize = this.chunkSize;
    b.chunkSplitter = this.chunkSplitter;
    b.indexSize = this.indexSize;
    b.qaPrompt = this.qaPrompt;
    b.parentId = this.parentId;
    b.metadata = this.metadata;
    b.customPdfParse = this.customPdfParse;
    b.datasetId = this.datasetId;
    b.tags = this.tags;
    b.name = this.name;
    b.text = this.text;
    return b;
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
   * 分块触发时机
   * Allowed values: "minSize", "forceChunk", "maxSize".
   */
  @JsonProperty("chunkTriggerType")
  public JsonField<String> chunkTriggerType() {
    return chunkTriggerType;
  }

  /**
   * 分块触发最小大小
   */
  @JsonProperty("chunkTriggerMinSize")
  public JsonField<Double> chunkTriggerMinSize() {
    return chunkTriggerMinSize;
  }

  /**
   * 增加集合名到分块里
   */
  @JsonProperty("dataEnhanceCollectionName")
  public JsonField<Boolean> dataEnhanceCollectionName() {
    return dataEnhanceCollectionName;
  }

  /**
   * 图片索引
   */
  @JsonProperty("imageIndex")
  public JsonField<Boolean> imageIndex() {
    return imageIndex;
  }

  /**
   * 自动生成索引
   */
  @JsonProperty("autoIndexes")
  public JsonField<Boolean> autoIndexes() {
    return autoIndexes;
  }

  /**
   * 索引前缀标题
   */
  @JsonProperty("indexPrefixTitle")
  public JsonField<Boolean> indexPrefixTitle() {
    return indexPrefixTitle;
  }

  /**
   * 系统参数/自定义参数
   * Allowed values: "auto", "custom", "intelligent".
   */
  @JsonProperty("chunkSettingMode")
  public JsonField<String> chunkSettingMode() {
    return chunkSettingMode;
  }

  /**
   * 分块拆分模式
   * Allowed values: "paragraph", "size", "char".
   */
  @JsonProperty("chunkSplitMode")
  public JsonField<String> chunkSplitMode() {
    return chunkSplitMode;
  }

  /**
   * 段落分块 AI 模式
   * Allowed values: "auto", "force", "forbid".
   */
  @JsonProperty("paragraphChunkAIMode")
  public JsonField<String> paragraphChunkAiMode() {
    return paragraphChunkAiMode;
  }

  /**
   * 段落分块深度
   */
  @JsonProperty("paragraphChunkDeep")
  public JsonField<Double> paragraphChunkDeep() {
    return paragraphChunkDeep;
  }

  /**
   * 段落分块最小大小
   */
  @JsonProperty("paragraphChunkMinSize")
  public JsonField<Double> paragraphChunkMinSize() {
    return paragraphChunkMinSize;
  }

  /**
   * 分块大小
   */
  @JsonProperty("chunkSize")
  public JsonField<Double> chunkSize() {
    return chunkSize;
  }

  /**
   * 自定义最高优先分割符号
   */
  @JsonProperty("chunkSplitter")
  public JsonField<String> chunkSplitter() {
    return chunkSplitter;
  }

  /**
   * 索引大小
   */
  @JsonProperty("indexSize")
  public JsonField<Double> indexSize() {
    return indexSize;
  }

  /**
   * QA 拆分提示词
   */
  @JsonProperty("qaPrompt")
  public JsonField<String> qaPrompt() {
    return qaPrompt;
  }

  /**
   * 父级目录 ID
   */
  @JsonProperty("parentId")
  public JsonField<String> parentId() {
    return parentId;
  }

  /**
   * 元数据
   */
  @JsonProperty("metadata")
  public JsonField<Map<String, Object>> metadata() {
    return metadata;
  }

  /**
   * 自定义 PDF 解析
   */
  @JsonProperty("customPdfParse")
  public JsonField<Boolean> customPdfParse() {
    return customPdfParse;
  }

  /**
   * 数据集 ID
   */
  @JsonProperty("datasetId")
  public String datasetId() {
    return datasetId;
  }

  /**
   * 标签列表。字符串元素为旧格式标签名（按名称归并到 default_tag array 标签）；对象元素为 { tag: 标签名, value: 标签值 }，按标签名解析
   */
  @JsonProperty("tags")
  public JsonField<List<DatasetTagInput>> tags() {
    return tags;
  }

  /**
   * 集合名称
   */
  @JsonProperty("name")
  public String name() {
    return name;
  }

  /**
   * 文本内容
   */
  @JsonProperty("text")
  public String text() {
    return text;
  }

  public static final class Builder {
    private JsonField<String> trainingType = JsonField.ofMissing();
    private JsonField<String> chunkTriggerType = JsonField.ofMissing();
    private JsonField<Double> chunkTriggerMinSize = JsonField.ofMissing();
    private JsonField<Boolean> dataEnhanceCollectionName = JsonField.ofMissing();
    private JsonField<Boolean> imageIndex = JsonField.ofMissing();
    private JsonField<Boolean> autoIndexes = JsonField.ofMissing();
    private JsonField<Boolean> indexPrefixTitle = JsonField.ofMissing();
    private JsonField<String> chunkSettingMode = JsonField.ofMissing();
    private JsonField<String> chunkSplitMode = JsonField.ofMissing();
    private JsonField<String> paragraphChunkAiMode = JsonField.ofMissing();
    private JsonField<Double> paragraphChunkDeep = JsonField.ofMissing();
    private JsonField<Double> paragraphChunkMinSize = JsonField.ofMissing();
    private JsonField<Double> chunkSize = JsonField.ofMissing();
    private JsonField<String> chunkSplitter = JsonField.ofMissing();
    private JsonField<Double> indexSize = JsonField.ofMissing();
    private JsonField<String> qaPrompt = JsonField.ofMissing();
    private JsonField<String> parentId = JsonField.ofMissing();
    private JsonField<Map<String, Object>> metadata = JsonField.ofMissing();
    private JsonField<Boolean> customPdfParse = JsonField.ofMissing();
    private String datasetId;
    private JsonField<List<DatasetTagInput>> tags = JsonField.ofMissing();
    private String name;
    private String text;

    private Builder() {}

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
     * 分块触发时机
     * Allowed values: "minSize", "forceChunk", "maxSize".
     */
    public Builder chunkTriggerType(String value) {
      this.chunkTriggerType = JsonField.ofNullable(value);
      return this;
    }

    public Builder chunkTriggerTypeField(JsonField<String> field) {
      this.chunkTriggerType = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder chunkTriggerTypeNull() {
      this.chunkTriggerType = JsonField.ofNull();
      return this;
    }

    public Builder omitChunkTriggerType() {
      this.chunkTriggerType = JsonField.ofMissing();
      return this;
    }

    /**
     * 分块触发最小大小
     */
    public Builder chunkTriggerMinSize(Double value) {
      this.chunkTriggerMinSize = JsonField.ofNullable(value);
      return this;
    }

    public Builder chunkTriggerMinSizeField(JsonField<Double> field) {
      this.chunkTriggerMinSize = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder chunkTriggerMinSizeNull() {
      this.chunkTriggerMinSize = JsonField.ofNull();
      return this;
    }

    public Builder omitChunkTriggerMinSize() {
      this.chunkTriggerMinSize = JsonField.ofMissing();
      return this;
    }

    /**
     * 增加集合名到分块里
     */
    public Builder dataEnhanceCollectionName(Boolean value) {
      this.dataEnhanceCollectionName = JsonField.ofNullable(value);
      return this;
    }

    public Builder dataEnhanceCollectionNameField(JsonField<Boolean> field) {
      this.dataEnhanceCollectionName = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder dataEnhanceCollectionNameNull() {
      this.dataEnhanceCollectionName = JsonField.ofNull();
      return this;
    }

    public Builder omitDataEnhanceCollectionName() {
      this.dataEnhanceCollectionName = JsonField.ofMissing();
      return this;
    }

    /**
     * 图片索引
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
     * 自动生成索引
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
     * 索引前缀标题
     */
    public Builder indexPrefixTitle(Boolean value) {
      this.indexPrefixTitle = JsonField.ofNullable(value);
      return this;
    }

    public Builder indexPrefixTitleField(JsonField<Boolean> field) {
      this.indexPrefixTitle = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder indexPrefixTitleNull() {
      this.indexPrefixTitle = JsonField.ofNull();
      return this;
    }

    public Builder omitIndexPrefixTitle() {
      this.indexPrefixTitle = JsonField.ofMissing();
      return this;
    }

    /**
     * 系统参数/自定义参数
     * Allowed values: "auto", "custom", "intelligent".
     */
    public Builder chunkSettingMode(String value) {
      this.chunkSettingMode = JsonField.ofNullable(value);
      return this;
    }

    public Builder chunkSettingModeField(JsonField<String> field) {
      this.chunkSettingMode = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder chunkSettingModeNull() {
      this.chunkSettingMode = JsonField.ofNull();
      return this;
    }

    public Builder omitChunkSettingMode() {
      this.chunkSettingMode = JsonField.ofMissing();
      return this;
    }

    /**
     * 分块拆分模式
     * Allowed values: "paragraph", "size", "char".
     */
    public Builder chunkSplitMode(String value) {
      this.chunkSplitMode = JsonField.ofNullable(value);
      return this;
    }

    public Builder chunkSplitModeField(JsonField<String> field) {
      this.chunkSplitMode = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder chunkSplitModeNull() {
      this.chunkSplitMode = JsonField.ofNull();
      return this;
    }

    public Builder omitChunkSplitMode() {
      this.chunkSplitMode = JsonField.ofMissing();
      return this;
    }

    /**
     * 段落分块 AI 模式
     * Allowed values: "auto", "force", "forbid".
     */
    public Builder paragraphChunkAiMode(String value) {
      this.paragraphChunkAiMode = JsonField.ofNullable(value);
      return this;
    }

    public Builder paragraphChunkAiModeField(JsonField<String> field) {
      this.paragraphChunkAiMode = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder paragraphChunkAiModeNull() {
      this.paragraphChunkAiMode = JsonField.ofNull();
      return this;
    }

    public Builder omitParagraphChunkAiMode() {
      this.paragraphChunkAiMode = JsonField.ofMissing();
      return this;
    }

    /**
     * 段落分块深度
     */
    public Builder paragraphChunkDeep(Double value) {
      this.paragraphChunkDeep = JsonField.ofNullable(value);
      return this;
    }

    public Builder paragraphChunkDeepField(JsonField<Double> field) {
      this.paragraphChunkDeep = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder paragraphChunkDeepNull() {
      this.paragraphChunkDeep = JsonField.ofNull();
      return this;
    }

    public Builder omitParagraphChunkDeep() {
      this.paragraphChunkDeep = JsonField.ofMissing();
      return this;
    }

    /**
     * 段落分块最小大小
     */
    public Builder paragraphChunkMinSize(Double value) {
      this.paragraphChunkMinSize = JsonField.ofNullable(value);
      return this;
    }

    public Builder paragraphChunkMinSizeField(JsonField<Double> field) {
      this.paragraphChunkMinSize = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder paragraphChunkMinSizeNull() {
      this.paragraphChunkMinSize = JsonField.ofNull();
      return this;
    }

    public Builder omitParagraphChunkMinSize() {
      this.paragraphChunkMinSize = JsonField.ofMissing();
      return this;
    }

    /**
     * 分块大小
     */
    public Builder chunkSize(Double value) {
      this.chunkSize = JsonField.ofNullable(value);
      return this;
    }

    public Builder chunkSizeField(JsonField<Double> field) {
      this.chunkSize = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder chunkSizeNull() {
      this.chunkSize = JsonField.ofNull();
      return this;
    }

    public Builder omitChunkSize() {
      this.chunkSize = JsonField.ofMissing();
      return this;
    }

    /**
     * 自定义最高优先分割符号
     */
    public Builder chunkSplitter(String value) {
      this.chunkSplitter = JsonField.ofNullable(value);
      return this;
    }

    public Builder chunkSplitterField(JsonField<String> field) {
      this.chunkSplitter = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder chunkSplitterNull() {
      this.chunkSplitter = JsonField.ofNull();
      return this;
    }

    public Builder omitChunkSplitter() {
      this.chunkSplitter = JsonField.ofMissing();
      return this;
    }

    /**
     * 索引大小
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
     * QA 拆分提示词
     */
    public Builder qaPrompt(String value) {
      this.qaPrompt = JsonField.ofNullable(value);
      return this;
    }

    public Builder qaPromptField(JsonField<String> field) {
      this.qaPrompt = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder qaPromptNull() {
      this.qaPrompt = JsonField.ofNull();
      return this;
    }

    public Builder omitQaPrompt() {
      this.qaPrompt = JsonField.ofMissing();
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
     * 元数据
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

    /**
     * 自定义 PDF 解析
     */
    public Builder customPdfParse(Boolean value) {
      this.customPdfParse = JsonField.ofNullable(value);
      return this;
    }

    public Builder customPdfParseField(JsonField<Boolean> field) {
      this.customPdfParse = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder customPdfParseNull() {
      this.customPdfParse = JsonField.ofNull();
      return this;
    }

    public Builder omitCustomPdfParse() {
      this.customPdfParse = JsonField.ofMissing();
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
     * 集合名称
     */
    public Builder name(String value) {
      this.name = value;
      return this;
    }

    /**
     * 文本内容
     */
    public Builder text(String value) {
      this.text = value;
      return this;
    }

    public DatasetsCollectionsCreateByTextParams build() {
      return new DatasetsCollectionsCreateByTextParams(this);
    }
  }
}
