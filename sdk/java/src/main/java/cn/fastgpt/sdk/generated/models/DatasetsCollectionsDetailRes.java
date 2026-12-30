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
 * DatasetsCollectionsDetailRes represents the response payload for {@code datasets.collections.detail} (GET /core/dataset/collection/detail).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsCollectionsDetailRes {
  @JsonProperty("chunkTriggerType")
  private String chunkTriggerType;

  @JsonProperty("chunkTriggerMinSize")
  private Double chunkTriggerMinSize;

  @JsonProperty("dataEnhanceCollectionName")
  private Boolean dataEnhanceCollectionName;

  @JsonProperty("imageIndex")
  private Boolean imageIndex;

  @JsonProperty("autoIndexes")
  private Boolean autoIndexes;

  @JsonProperty("indexPrefixTitle")
  private Boolean indexPrefixTitle;

  @JsonProperty("chunkSettingMode")
  private String chunkSettingMode;

  @JsonProperty("chunkSplitMode")
  private String chunkSplitMode;

  @JsonProperty("paragraphChunkAIMode")
  private String paragraphChunkAiMode;

  @JsonProperty("paragraphChunkDeep")
  private Double paragraphChunkDeep;

  @JsonProperty("paragraphChunkMinSize")
  private Double paragraphChunkMinSize;

  @JsonProperty("chunkSize")
  private Double chunkSize;

  @JsonProperty("chunkSplitter")
  private String chunkSplitter;

  @JsonProperty("indexSize")
  private Double indexSize;

  @JsonProperty("qaPrompt")
  private String qaPrompt;

  @JsonProperty("_id")
  private String id_;

  @JsonProperty("teamId")
  private String teamId;

  @JsonProperty("tmbId")
  private String tmbId;

  @JsonProperty("datasetId")
  private String datasetId;

  @JsonProperty("parentId")
  private String parentId;

  @JsonProperty("name")
  private String name;

  @JsonProperty("type")
  private String type;

  @JsonProperty("tags")
  private List<DatasetsCollectionsDetailResTagsItem> tags;

  @JsonProperty("createTime")
  private String createTime;

  @JsonProperty("updateTime")
  private String updateTime;

  @JsonProperty("forbid")
  private Boolean forbid;

  @JsonProperty("inheritPermission")
  private Boolean inheritPermission;

  @JsonProperty("fileId")
  private String fileId;

  @JsonProperty("chunkImagePrefixId")
  private String chunkImagePrefixId;

  @JsonProperty("rawLink")
  private String rawLink;

  @JsonProperty("externalFileId")
  private String externalFileId;

  @JsonProperty("apiFileId")
  private String apiFileId;

  @JsonProperty("apiFileParentId")
  private String apiFileParentId;

  @JsonProperty("syncChildren")
  private Boolean syncChildren;

  @JsonProperty("externalFileUrl")
  private String externalFileUrl;

  @JsonProperty("rawTextLength")
  private Double rawTextLength;

  @JsonProperty("hashRawText")
  private String hashRawText;

  @JsonProperty("parseIncomplete")
  private Boolean parseIncomplete;

  @JsonProperty("metadata")
  private Map<String, Object> metadata;

  @JsonProperty("customPdfParse")
  private Boolean customPdfParse;

  @JsonProperty("trainingType")
  private String trainingType;

  @JsonProperty("dataset")
  private DatasetsCollectionsDetailResDataset dataset;

  @JsonProperty("sourceName")
  private String sourceName;

  @JsonProperty("sourceId")
  private String sourceId;

  @JsonProperty("file")
  private DatasetsCollectionsDetailResFile file;

  @JsonProperty("permission")
  private DatasetsCollectionsDetailResPermission permission;

  @JsonProperty("indexAmount")
  private Double indexAmount;

  @JsonProperty("errorCount")
  private Double errorCount;

  @JsonProperty("trainingAmount")
  private Double trainingAmount;

  @JsonProperty("activeTrainingAmount")
  private Double activeTrainingAmount;

  @JsonProperty("finalErrorAmount")
  private Double finalErrorAmount;

  @JsonProperty("hasError")
  private Boolean hasError;

  @JsonProperty("slowestTrainingMode")
  private String slowestTrainingMode;

  @JsonProperty("slowestTrainingStatus")
  private String slowestTrainingStatus;

  @JsonProperty("pausedStatus")
  private String pausedStatus;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsCollectionsDetailRes() {}

  /**
   * 分块触发时机
   * Allowed values: "minSize", "forceChunk", "maxSize".
   */
  @JsonProperty("chunkTriggerType")
  public String chunkTriggerType() {
    return chunkTriggerType;
  }

  /**
   * 分块触发最小大小
   */
  @JsonProperty("chunkTriggerMinSize")
  public Double chunkTriggerMinSize() {
    return chunkTriggerMinSize;
  }

  /**
   * 增加集合名到分块里
   */
  @JsonProperty("dataEnhanceCollectionName")
  public Boolean dataEnhanceCollectionName() {
    return dataEnhanceCollectionName;
  }

  /**
   * 图片索引
   */
  @JsonProperty("imageIndex")
  public Boolean imageIndex() {
    return imageIndex;
  }

  /**
   * 自动生成索引
   */
  @JsonProperty("autoIndexes")
  public Boolean autoIndexes() {
    return autoIndexes;
  }

  /**
   * 索引前缀标题
   */
  @JsonProperty("indexPrefixTitle")
  public Boolean indexPrefixTitle() {
    return indexPrefixTitle;
  }

  /**
   * 系统参数/自定义参数
   * Allowed values: "auto", "custom", "intelligent".
   */
  @JsonProperty("chunkSettingMode")
  public String chunkSettingMode() {
    return chunkSettingMode;
  }

  /**
   * 分块拆分模式
   * Allowed values: "paragraph", "size", "char".
   */
  @JsonProperty("chunkSplitMode")
  public String chunkSplitMode() {
    return chunkSplitMode;
  }

  /**
   * 段落分块 AI 模式
   * Allowed values: "auto", "force", "forbid".
   */
  @JsonProperty("paragraphChunkAIMode")
  public String paragraphChunkAiMode() {
    return paragraphChunkAiMode;
  }

  /**
   * 段落分块深度
   */
  @JsonProperty("paragraphChunkDeep")
  public Double paragraphChunkDeep() {
    return paragraphChunkDeep;
  }

  /**
   * 段落分块最小大小
   */
  @JsonProperty("paragraphChunkMinSize")
  public Double paragraphChunkMinSize() {
    return paragraphChunkMinSize;
  }

  /**
   * 分块大小
   */
  @JsonProperty("chunkSize")
  public Double chunkSize() {
    return chunkSize;
  }

  /**
   * 自定义最高优先分割符号
   */
  @JsonProperty("chunkSplitter")
  public String chunkSplitter() {
    return chunkSplitter;
  }

  /**
   * 索引大小
   */
  @JsonProperty("indexSize")
  public Double indexSize() {
    return indexSize;
  }

  /**
   * QA 拆分提示词
   */
  @JsonProperty("qaPrompt")
  public String qaPrompt() {
    return qaPrompt;
  }

  /**
   * 集合 ID
   */
  @JsonProperty("_id")
  public String id_() {
    return id_;
  }

  /**
   * 团队 ID
   */
  @JsonProperty("teamId")
  public String teamId() {
    return teamId;
  }

  /**
   * 团队成员 ID
   */
  @JsonProperty("tmbId")
  public String tmbId() {
    return tmbId;
  }

  /**
   * 数据集 ID
   */
  @JsonProperty("datasetId")
  public String datasetId() {
    return datasetId;
  }

  /**
   * 父级 ID
   */
  @JsonProperty("parentId")
  public String parentId() {
    return parentId;
  }

  /**
   * 名称
   */
  @JsonProperty("name")
  public String name() {
    return name;
  }

  /**
   * 集合类型
   * Allowed values: "folder", "virtual", "file", "link", "externalFile", "apiFile", "images", "audio", "video", "unknown".
   */
  @JsonProperty("type")
  public String type() {
    return type;
  }

  /**
   * 标签。string 为标签名；新格式为 { tag, value }
   */
  @JsonProperty("tags")
  public List<DatasetsCollectionsDetailResTagsItem> tags() {
    return tags;
  }

  /**
   * 创建时间
   */
  @JsonProperty("createTime")
  public String createTime() {
    return createTime;
  }

  /**
   * 更新时间
   */
  @JsonProperty("updateTime")
  public String updateTime() {
    return updateTime;
  }

  /**
   * 是否禁用
   */
  @JsonProperty("forbid")
  public Boolean forbid() {
    return forbid;
  }

  /**
   * 继承权限：true=快照合并父级，false=独立配置
   */
  @JsonProperty("inheritPermission")
  public Boolean inheritPermission() {
    return inheritPermission;
  }

  /**
   * 文件 ID
   */
  @JsonProperty("fileId")
  public String fileId() {
    return fileId;
  }

  /**
   * 直接写入分块正文图片的稳定目录标识，由服务端维护，重训时继承
   */
  @JsonProperty("chunkImagePrefixId")
  public String chunkImagePrefixId() {
    return chunkImagePrefixId;
  }

  /**
   * 原始链接
   */
  @JsonProperty("rawLink")
  public String rawLink() {
    return rawLink;
  }

  /**
   * 外部文件 ID
   */
  @JsonProperty("externalFileId")
  public String externalFileId() {
    return externalFileId;
  }

  /**
   * API 文件 ID
   */
  @JsonProperty("apiFileId")
  public String apiFileId() {
    return apiFileId;
  }

  /**
   * API 文件父级 ID
   */
  @JsonProperty("apiFileParentId")
  public String apiFileParentId() {
    return apiFileParentId;
  }

  /**
   * API 集合是否自动同步新增直属子级；缺省兼容存量视为 true
   */
  @JsonProperty("syncChildren")
  public Boolean syncChildren() {
    return syncChildren;
  }

  /**
   * 外部文件 URL
   */
  @JsonProperty("externalFileUrl")
  public String externalFileUrl() {
    return externalFileUrl;
  }

  /**
   * 原始文本长度
   */
  @JsonProperty("rawTextLength")
  public Double rawTextLength() {
    return rawTextLength;
  }

  /**
   * 文本哈希
   */
  @JsonProperty("hashRawText")
  public String hashRawText() {
    return hashRawText;
  }

  /**
   * 正式分块已被部分清旧或部分转正但尚未完整落地；下轮同步必须清旧重跑
   */
  @JsonProperty("parseIncomplete")
  public Boolean parseIncomplete() {
    return parseIncomplete;
  }

  /**
   * 其他元数据
   */
  @JsonProperty("metadata")
  public Map<String, Object> metadata() {
    return metadata;
  }

  /**
   * 自定义 PDF 解析
   */
  @JsonProperty("customPdfParse")
  public Boolean customPdfParse() {
    return customPdfParse;
  }

  /**
   * 训练类型
   * Allowed values: "chunk", "qa", "imageParse", "backup", "template", "auto".
   */
  @JsonProperty("trainingType")
  public String trainingType() {
    return trainingType;
  }

  @JsonProperty("dataset")
  public DatasetsCollectionsDetailResDataset dataset() {
    return dataset;
  }

  /**
   * 来源名称
   */
  @JsonProperty("sourceName")
  public String sourceName() {
    return sourceName;
  }

  /**
   * 来源 ID
   */
  @JsonProperty("sourceId")
  public String sourceId() {
    return sourceId;
  }

  /**
   * 文件信息
   */
  @JsonProperty("file")
  public DatasetsCollectionsDetailResFile file() {
    return file;
  }

  /**
   * 权限对象序列化后的 JSON 结构
   */
  @JsonProperty("permission")
  public DatasetsCollectionsDetailResPermission permission() {
    return permission;
  }

  /**
   * 索引数量
   */
  @JsonProperty("indexAmount")
  public Double indexAmount() {
    return indexAmount;
  }

  /**
   * 错误数量
   */
  @JsonProperty("errorCount")
  public Double errorCount() {
    return errorCount;
  }

  /**
   * 剩余训练数量
   */
  @JsonProperty("trainingAmount")
  public Double trainingAmount() {
    return trainingAmount;
  }

  /**
   * 仍会继续处理的训练数量
   */
  @JsonProperty("activeTrainingAmount")
  public Double activeTrainingAmount() {
    return activeTrainingAmount;
  }

  /**
   * 最终/阻塞异常训练数量
   */
  @JsonProperty("finalErrorAmount")
  public Double finalErrorAmount() {
    return finalErrorAmount;
  }

  /**
   * 是否存在最终/阻塞异常
   */
  @JsonProperty("hasError")
  public Boolean hasError() {
    return hasError;
  }

  /**
   * 最慢训练阶段
   * Allowed values: "chunk", "parse", "rebuildIndex", "rebuildSynonym", "index", "qa", "auto", "image", "imageParse", "unknown".
   */
  @JsonProperty("slowestTrainingMode")
  public String slowestTrainingMode() {
    return slowestTrainingMode;
  }

  /**
   * 最慢训练阶段状态
   * Allowed values: "running", "error", "ready", "unknown".
   */
  @JsonProperty("slowestTrainingStatus")
  public String slowestTrainingStatus() {
    return slowestTrainingStatus;
  }

  /**
   * 集合因团队额度不足暂停的原因（积分不足或知识库容量不足）
   * Allowed values: "paused_unpaid", "paused_capacity".
   */
  @JsonProperty("pausedStatus")
  public String pausedStatus() {
    return pausedStatus;
  }

  @JsonAnySetter
  void putAdditionalProperty(String key, Object value) {
    if (key != null) {
      this.additionalProperties.put(key, value);
    }
  }

  @JsonAnyGetter
  public Map<String, Object> additionalProperties() {
    return Collections.unmodifiableMap(additionalProperties);
  }

  public static final class DatasetsCollectionsDetailResTagsItemVariant2Value {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public DatasetsCollectionsDetailResTagsItemVariant2Value(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static DatasetsCollectionsDetailResTagsItemVariant2Value fromJson(JsonNode rawJson) {
      return new DatasetsCollectionsDetailResTagsItemVariant2Value(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isText() {
      return rawJson != null && rawJson.isTextual();
    }

    public Optional<String> asText() {
      return isText() ? Optional.of(rawJson.asText()) : Optional.empty();
    }

    public String text() {
      return isText() ? rawJson.asText() : null;
    }

    public boolean isNumber() {
      return rawJson != null && rawJson.isNumber();
    }

    public Optional<Double> asNumber() {
      return isNumber() ? Optional.of(rawJson.asDouble()) : Optional.empty();
    }

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<String>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<String>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<String> list() {
      return asList().orElse(null);
    }
  }

  /**
   * DatasetsCollectionsDetailResTagsItem Variant2 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResTagsItemVariant2 {
    @JsonProperty("tag")
    private String tag;

    @JsonProperty("value")
    private DatasetsCollectionsDetailResTagsItemVariant2Value value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResTagsItemVariant2() {}

    @JsonProperty("tag")
    public String tag() {
      return tag;
    }

    @JsonProperty("value")
    public DatasetsCollectionsDetailResTagsItemVariant2Value value() {
      return value;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  public static final class DatasetsCollectionsDetailResTagsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public DatasetsCollectionsDetailResTagsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static DatasetsCollectionsDetailResTagsItem fromJson(JsonNode rawJson) {
      return new DatasetsCollectionsDetailResTagsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isText() {
      return rawJson != null && rawJson.isTextual();
    }

    public Optional<String> asText() {
      return isText() ? Optional.of(rawJson.asText()) : Optional.empty();
    }

    public String text() {
      return isText() ? rawJson.asText() : null;
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<DatasetsCollectionsDetailResTagsItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, DatasetsCollectionsDetailResTagsItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 文档权限切换中，仅公开方向
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetCollectionPermissionTask {
    @JsonProperty("enable")
    private Boolean enable;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetCollectionPermissionTask() {}

    /**
     * 正在开启文档权限，false 表示正在清理
     */
    @JsonProperty("enable")
    public Boolean enable() {
      return enable;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 网站配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetWebsiteConfig {
    @JsonProperty("url")
    private String url;

    @JsonProperty("selector")
    private String selector;

    @JsonProperty("saveUrlPrefix")
    private String saveUrlPrefix;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetWebsiteConfig() {}

    /**
     * 网站 URL
     */
    @JsonProperty("url")
    public String url() {
      return url;
    }

    /**
     * 网站选择器
     */
    @JsonProperty("selector")
    public String selector() {
      return selector;
    }

    /**
     * 仅保存此地址及其子路径的页面，未设置时保存同域名页面
     */
    @JsonProperty("saveUrlPrefix")
    public String saveUrlPrefix() {
      return saveUrlPrefix;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 分块配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetChunkSettings {
    @JsonProperty("trainingType")
    private String trainingType;

    @JsonProperty("chunkTriggerType")
    private String chunkTriggerType;

    @JsonProperty("chunkTriggerMinSize")
    private Double chunkTriggerMinSize;

    @JsonProperty("dataEnhanceCollectionName")
    private Boolean dataEnhanceCollectionName;

    @JsonProperty("imageIndex")
    private Boolean imageIndex;

    @JsonProperty("autoIndexes")
    private Boolean autoIndexes;

    @JsonProperty("indexPrefixTitle")
    private Boolean indexPrefixTitle;

    @JsonProperty("chunkSettingMode")
    private String chunkSettingMode;

    @JsonProperty("chunkSplitMode")
    private String chunkSplitMode;

    @JsonProperty("paragraphChunkAIMode")
    private String paragraphChunkAiMode;

    @JsonProperty("paragraphChunkDeep")
    private Double paragraphChunkDeep;

    @JsonProperty("paragraphChunkMinSize")
    private Double paragraphChunkMinSize;

    @JsonProperty("chunkSize")
    private Double chunkSize;

    @JsonProperty("chunkSplitter")
    private String chunkSplitter;

    @JsonProperty("indexSize")
    private Double indexSize;

    @JsonProperty("qaPrompt")
    private String qaPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetChunkSettings() {}

    /**
     * 训练类型
     * Allowed values: "chunk", "qa", "imageParse", "backup", "template", "auto".
     */
    @JsonProperty("trainingType")
    public String trainingType() {
      return trainingType;
    }

    /**
     * 分块触发时机
     * Allowed values: "minSize", "forceChunk", "maxSize".
     */
    @JsonProperty("chunkTriggerType")
    public String chunkTriggerType() {
      return chunkTriggerType;
    }

    /**
     * 分块触发最小大小
     */
    @JsonProperty("chunkTriggerMinSize")
    public Double chunkTriggerMinSize() {
      return chunkTriggerMinSize;
    }

    /**
     * 增加集合名到分块里
     */
    @JsonProperty("dataEnhanceCollectionName")
    public Boolean dataEnhanceCollectionName() {
      return dataEnhanceCollectionName;
    }

    /**
     * 图片索引
     */
    @JsonProperty("imageIndex")
    public Boolean imageIndex() {
      return imageIndex;
    }

    /**
     * 自动生成索引
     */
    @JsonProperty("autoIndexes")
    public Boolean autoIndexes() {
      return autoIndexes;
    }

    /**
     * 索引前缀标题
     */
    @JsonProperty("indexPrefixTitle")
    public Boolean indexPrefixTitle() {
      return indexPrefixTitle;
    }

    /**
     * 系统参数/自定义参数
     * Allowed values: "auto", "custom", "intelligent".
     */
    @JsonProperty("chunkSettingMode")
    public String chunkSettingMode() {
      return chunkSettingMode;
    }

    /**
     * 分块拆分模式
     * Allowed values: "paragraph", "size", "char".
     */
    @JsonProperty("chunkSplitMode")
    public String chunkSplitMode() {
      return chunkSplitMode;
    }

    /**
     * 段落分块 AI 模式
     * Allowed values: "auto", "force", "forbid".
     */
    @JsonProperty("paragraphChunkAIMode")
    public String paragraphChunkAiMode() {
      return paragraphChunkAiMode;
    }

    /**
     * 段落分块深度
     */
    @JsonProperty("paragraphChunkDeep")
    public Double paragraphChunkDeep() {
      return paragraphChunkDeep;
    }

    /**
     * 段落分块最小大小
     */
    @JsonProperty("paragraphChunkMinSize")
    public Double paragraphChunkMinSize() {
      return paragraphChunkMinSize;
    }

    /**
     * 分块大小
     */
    @JsonProperty("chunkSize")
    public Double chunkSize() {
      return chunkSize;
    }

    /**
     * 自定义最高优先分割符号
     */
    @JsonProperty("chunkSplitter")
    public String chunkSplitter() {
      return chunkSplitter;
    }

    /**
     * 索引大小
     */
    @JsonProperty("indexSize")
    public Double indexSize() {
      return indexSize;
    }

    /**
     * QA 拆分提示词
     */
    @JsonProperty("qaPrompt")
    public String qaPrompt() {
      return qaPrompt;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 外部文档解析配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetSangforFileParseConfig {
    @JsonProperty("keep_header_footer")
    private Boolean keepHeaderFooter;

    @JsonProperty("keep_appendix")
    private Boolean keepAppendix;

    @JsonProperty("image_analysis")
    private Boolean imageAnalysis;

    @JsonProperty("chart_analysis")
    private Boolean chartAnalysis;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetSangforFileParseConfig() {}

    /**
     * 是否保留页眉页脚，默认关闭（删除页眉页脚）
     */
    @JsonProperty("keep_header_footer")
    public Boolean keepHeaderFooter() {
      return keepHeaderFooter;
    }

    /**
     * 是否保留附录，默认开启
     */
    @JsonProperty("keep_appendix")
    public Boolean keepAppendix() {
      return keepAppendix;
    }

    /**
     * 是否保留图片识别（含印章）结果，默认关闭
     */
    @JsonProperty("image_analysis")
    public Boolean imageAnalysis() {
      return imageAnalysis;
    }

    /**
     * 是否保留图表转表格结果（同时保留原图片），默认关闭
     */
    @JsonProperty("chart_analysis")
    public Boolean chartAnalysis() {
      return chartAnalysis;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * API 服务器配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetApiDatasetServerApiServer {
    @JsonProperty("baseUrl")
    private String baseUrl;

    @JsonProperty("authorization")
    private String authorization;

    @JsonProperty("basePath")
    private String basePath;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetApiDatasetServerApiServer() {}

    @JsonProperty("baseUrl")
    public String baseUrl() {
      return baseUrl;
    }

    @JsonProperty("authorization")
    public String authorization() {
      return authorization;
    }

    @JsonProperty("basePath")
    public String basePath() {
      return basePath;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 飞书服务器配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetApiDatasetServerFeishuServer {
    @JsonProperty("appId")
    private String appId;

    @JsonProperty("appSecret")
    private String appSecret;

    @JsonProperty("folderToken")
    private String folderToken;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetApiDatasetServerFeishuServer() {}

    @JsonProperty("appId")
    public String appId() {
      return appId;
    }

    @JsonProperty("appSecret")
    public String appSecret() {
      return appSecret;
    }

    @JsonProperty("folderToken")
    public String folderToken() {
      return folderToken;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 语雀服务器配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetApiDatasetServerYuqueServer {
    @JsonProperty("userId")
    private String userId;

    @JsonProperty("token")
    private String token;

    @JsonProperty("basePath")
    private String basePath;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetApiDatasetServerYuqueServer() {}

    @JsonProperty("userId")
    public String userId() {
      return userId;
    }

    @JsonProperty("token")
    public String token() {
      return token;
    }

    @JsonProperty("basePath")
    public String basePath() {
      return basePath;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 钉钉知识库配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetApiDatasetServerDingtalkServer {
    @JsonProperty("appKey")
    private String appKey;

    @JsonProperty("appSecret")
    private String appSecret;

    @JsonProperty("userId")
    private String userId;

    @JsonProperty("operatorId")
    private String operatorId;

    @JsonProperty("workspaceId")
    private String workspaceId;

    @JsonProperty("rootNodeId")
    private String rootNodeId;

    @JsonProperty("workspaceName")
    private String workspaceName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetApiDatasetServerDingtalkServer() {}

    @JsonProperty("appKey")
    public String appKey() {
      return appKey;
    }

    @JsonProperty("appSecret")
    public String appSecret() {
      return appSecret;
    }

    @JsonProperty("userId")
    public String userId() {
      return userId;
    }

    @JsonProperty("operatorId")
    public String operatorId() {
      return operatorId;
    }

    @JsonProperty("workspaceId")
    public String workspaceId() {
      return workspaceId;
    }

    @JsonProperty("rootNodeId")
    public String rootNodeId() {
      return rootNodeId;
    }

    @JsonProperty("workspaceName")
    public String workspaceName() {
      return workspaceName;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * API 服务器配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetApiDatasetServer {
    @JsonProperty("apiServer")
    private DatasetsCollectionsDetailResDatasetApiDatasetServerApiServer apiServer;

    @JsonProperty("feishuServer")
    private DatasetsCollectionsDetailResDatasetApiDatasetServerFeishuServer feishuServer;

    @JsonProperty("yuqueServer")
    private DatasetsCollectionsDetailResDatasetApiDatasetServerYuqueServer yuqueServer;

    @JsonProperty("dingtalkServer")
    private DatasetsCollectionsDetailResDatasetApiDatasetServerDingtalkServer dingtalkServer;

    @JsonProperty("permissionSync")
    private Boolean permissionSync;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetApiDatasetServer() {}

    /**
     * API 服务器配置
     */
    @JsonProperty("apiServer")
    public DatasetsCollectionsDetailResDatasetApiDatasetServerApiServer apiServer() {
      return apiServer;
    }

    /**
     * 飞书服务器配置
     */
    @JsonProperty("feishuServer")
    public DatasetsCollectionsDetailResDatasetApiDatasetServerFeishuServer feishuServer() {
      return feishuServer;
    }

    /**
     * 语雀服务器配置
     */
    @JsonProperty("yuqueServer")
    public DatasetsCollectionsDetailResDatasetApiDatasetServerYuqueServer yuqueServer() {
      return yuqueServer;
    }

    /**
     * 钉钉知识库配置
     */
    @JsonProperty("dingtalkServer")
    public DatasetsCollectionsDetailResDatasetApiDatasetServerDingtalkServer dingtalkServer() {
      return dingtalkServer;
    }

    /**
     * 外部文件权限同步。仅 custom apiServer 支持；开启即由外部列表全量接管 collection ACL
     */
    @JsonProperty("permissionSync")
    public Boolean permissionSync() {
      return permissionSync;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 第三方只读知识库插件配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetExternalDatasetConfig {
    @JsonProperty("pluginId")
    private String pluginId;

    @JsonProperty("source")
    private String source;

    @JsonProperty("remoteDatasetId")
    private String remoteDatasetId;

    @JsonProperty("remoteDatasetName")
    private String remoteDatasetName;

    @JsonProperty("secrets")
    private Map<String, Object> secrets;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetExternalDatasetConfig() {}

    /**
     * 第三方知识库插件 ID
     */
    @JsonProperty("pluginId")
    public String pluginId() {
      return pluginId;
    }

    /**
     * 插件来源，默认 system
     */
    @JsonProperty("source")
    public String source() {
      return source;
    }

    /**
     * 远端平台知识库 ID（支持 listDatasets 的插件）
     */
    @JsonProperty("remoteDatasetId")
    public String remoteDatasetId() {
      return remoteDatasetId;
    }

    /**
     * 远端平台知识库名称（仅展示）
     */
    @JsonProperty("remoteDatasetName")
    public String remoteDatasetName() {
      return remoteDatasetName;
    }

    /**
     * 插件实例配置（密文字段入库加密、接口返回脱敏）
     */
    @JsonProperty("secrets")
    public Map<String, Object> secrets() {
      return secrets;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * API 服务器配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetApiServer {
    @JsonProperty("baseUrl")
    private String baseUrl;

    @JsonProperty("authorization")
    private String authorization;

    @JsonProperty("basePath")
    private String basePath;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetApiServer() {}

    @JsonProperty("baseUrl")
    public String baseUrl() {
      return baseUrl;
    }

    @JsonProperty("authorization")
    public String authorization() {
      return authorization;
    }

    @JsonProperty("basePath")
    public String basePath() {
      return basePath;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 飞书服务器配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetFeishuServer {
    @JsonProperty("appId")
    private String appId;

    @JsonProperty("appSecret")
    private String appSecret;

    @JsonProperty("folderToken")
    private String folderToken;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetFeishuServer() {}

    @JsonProperty("appId")
    public String appId() {
      return appId;
    }

    @JsonProperty("appSecret")
    public String appSecret() {
      return appSecret;
    }

    @JsonProperty("folderToken")
    public String folderToken() {
      return folderToken;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 语雀服务器配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetYuqueServer {
    @JsonProperty("userId")
    private String userId;

    @JsonProperty("token")
    private String token;

    @JsonProperty("basePath")
    private String basePath;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetYuqueServer() {}

    @JsonProperty("userId")
    public String userId() {
      return userId;
    }

    @JsonProperty("token")
    public String token() {
      return token;
    }

    @JsonProperty("basePath")
    public String basePath() {
      return basePath;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 钉钉知识库配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDatasetDingtalkServer {
    @JsonProperty("appKey")
    private String appKey;

    @JsonProperty("appSecret")
    private String appSecret;

    @JsonProperty("userId")
    private String userId;

    @JsonProperty("operatorId")
    private String operatorId;

    @JsonProperty("workspaceId")
    private String workspaceId;

    @JsonProperty("rootNodeId")
    private String rootNodeId;

    @JsonProperty("workspaceName")
    private String workspaceName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDatasetDingtalkServer() {}

    @JsonProperty("appKey")
    public String appKey() {
      return appKey;
    }

    @JsonProperty("appSecret")
    public String appSecret() {
      return appSecret;
    }

    @JsonProperty("userId")
    public String userId() {
      return userId;
    }

    @JsonProperty("operatorId")
    public String operatorId() {
      return operatorId;
    }

    @JsonProperty("workspaceId")
    public String workspaceId() {
      return workspaceId;
    }

    @JsonProperty("rootNodeId")
    public String rootNodeId() {
      return rootNodeId;
    }

    @JsonProperty("workspaceName")
    public String workspaceName() {
      return workspaceName;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResDataset {
    @JsonProperty("_id")
    private String id_;

    @JsonProperty("parentId")
    private String parentId;

    @JsonProperty("ancestorIds")
    private List<String> ancestorIds;

    @Deprecated
    @JsonProperty("userId")
    private String userId;

    @JsonProperty("teamId")
    private String teamId;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("createTime")
    private String createTime;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("inheritPermission")
    private Boolean inheritPermission;

    @JsonProperty("collectionPermissionTask")
    private DatasetsCollectionsDetailResDatasetCollectionPermissionTask collectionPermissionTask;

    @JsonProperty("collectionPermissionEnabled")
    private Boolean collectionPermissionEnabled;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("name")
    private String name;

    @JsonProperty("intro")
    private String intro;

    @JsonProperty("type")
    private String type;

    @JsonProperty("vectorModelId")
    private String vectorModelId;

    @JsonProperty("agentModelId")
    private String agentModelId;

    @JsonProperty("vlmModelId")
    private String vlmModelId;

    @JsonProperty("audioModelId")
    private String audioModelId;

    @JsonProperty("videoModelId")
    private String videoModelId;

    @Deprecated
    @JsonProperty("vectorModel")
    private String vectorModel;

    @Deprecated
    @JsonProperty("agentModel")
    private String agentModel;

    @Deprecated
    @JsonProperty("vlmModel")
    private String vlmModel;

    @JsonProperty("websiteConfig")
    private DatasetsCollectionsDetailResDatasetWebsiteConfig websiteConfig;

    @JsonProperty("chunkSettings")
    private DatasetsCollectionsDetailResDatasetChunkSettings chunkSettings;

    @JsonProperty("sangforFileParseConfig")
    private DatasetsCollectionsDetailResDatasetSangforFileParseConfig sangforFileParseConfig;

    @JsonProperty("apiDatasetServer")
    private DatasetsCollectionsDetailResDatasetApiDatasetServer apiDatasetServer;

    @JsonProperty("externalDatasetConfig")
    private DatasetsCollectionsDetailResDatasetExternalDatasetConfig externalDatasetConfig;

    @JsonProperty("deleteTime")
    private String deleteTime;

    @JsonProperty("autoSync")
    private Boolean autoSync;

    @JsonProperty("syncAll")
    private Boolean syncAll;

    @Deprecated
    @JsonProperty("externalReadUrl")
    private String externalReadUrl;

    @Deprecated
    @JsonProperty("defaultPermission")
    private Double defaultPermission;

    @Deprecated
    @JsonProperty("apiServer")
    private DatasetsCollectionsDetailResDatasetApiServer apiServer;

    @Deprecated
    @JsonProperty("feishuServer")
    private DatasetsCollectionsDetailResDatasetFeishuServer feishuServer;

    @Deprecated
    @JsonProperty("yuqueServer")
    private DatasetsCollectionsDetailResDatasetYuqueServer yuqueServer;

    @Deprecated
    @JsonProperty("dingtalkServer")
    private DatasetsCollectionsDetailResDatasetDingtalkServer dingtalkServer;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResDataset() {}

    /**
     * 数据集 ID
     */
    @JsonProperty("_id")
    public String id_() {
      return id_;
    }

    /**
     * 父级 ID
     */
    @JsonProperty("parentId")
    public String parentId() {
      return parentId;
    }

    /**
     * 仅文件夹持久化的祖先目录路径，不包含自身
     */
    @JsonProperty("ancestorIds")
    public List<String> ancestorIds() {
      return ancestorIds;
    }

    /**
     * 用户 ID
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("userId")
    public String userId() {
      return userId;
    }

    /**
     * 团队 ID
     */
    @JsonProperty("teamId")
    public String teamId() {
      return teamId;
    }

    /**
     * 团队成员 ID
     */
    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    /**
     * 创建时间
     */
    @JsonProperty("createTime")
    public String createTime() {
      return createTime;
    }

    /**
     * 更新时间
     */
    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
    }

    /**
     * 继承权限
     */
    @JsonProperty("inheritPermission")
    public Boolean inheritPermission() {
      return inheritPermission;
    }

    /**
     * 文档权限切换中，仅公开方向
     */
    @JsonProperty("collectionPermissionTask")
    public DatasetsCollectionsDetailResDatasetCollectionPermissionTask collectionPermissionTask() {
      return collectionPermissionTask;
    }

    /**
     * collection 级权限开关：false 表示关闭态（默认，可读性等于 dataset）
     */
    @JsonProperty("collectionPermissionEnabled")
    public Boolean collectionPermissionEnabled() {
      return collectionPermissionEnabled;
    }

    /**
     * 头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 简介
     */
    @JsonProperty("intro")
    public String intro() {
      return intro;
    }

    /**
     * 数据集类型
     * Allowed values: "folder", "dataset", "websiteDataset", "externalFile", "apiDataset", "feishu", "yuque", "dingtalk", "externalDataset", "unknown".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 向量模型 ID
     */
    @JsonProperty("vectorModelId")
    public String vectorModelId() {
      return vectorModelId;
    }

    /**
     * AI 模型 ID
     */
    @JsonProperty("agentModelId")
    public String agentModelId() {
      return agentModelId;
    }

    /**
     * 视觉语言模型 ID
     */
    @JsonProperty("vlmModelId")
    public String vlmModelId() {
      return vlmModelId;
    }

    /**
     * 音频理解模型 ID
     */
    @JsonProperty("audioModelId")
    public String audioModelId() {
      return audioModelId;
    }

    /**
     * 视频理解模型 ID
     */
    @JsonProperty("videoModelId")
    public String videoModelId() {
      return videoModelId;
    }

    /**
     * 向量模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("vectorModel")
    public String vectorModel() {
      return vectorModel;
    }

    /**
     * AI 模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("agentModel")
    public String agentModel() {
      return agentModel;
    }

    /**
     * 视觉语言模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("vlmModel")
    public String vlmModel() {
      return vlmModel;
    }

    /**
     * 网站配置
     */
    @JsonProperty("websiteConfig")
    public DatasetsCollectionsDetailResDatasetWebsiteConfig websiteConfig() {
      return websiteConfig;
    }

    /**
     * 分块配置
     */
    @JsonProperty("chunkSettings")
    public DatasetsCollectionsDetailResDatasetChunkSettings chunkSettings() {
      return chunkSettings;
    }

    /**
     * 外部文档解析配置
     */
    @JsonProperty("sangforFileParseConfig")
    public DatasetsCollectionsDetailResDatasetSangforFileParseConfig sangforFileParseConfig() {
      return sangforFileParseConfig;
    }

    /**
     * API 服务器配置
     */
    @JsonProperty("apiDatasetServer")
    public DatasetsCollectionsDetailResDatasetApiDatasetServer apiDatasetServer() {
      return apiDatasetServer;
    }

    /**
     * 第三方只读知识库插件配置
     */
    @JsonProperty("externalDatasetConfig")
    public DatasetsCollectionsDetailResDatasetExternalDatasetConfig externalDatasetConfig() {
      return externalDatasetConfig;
    }

    /**
     * 删除时间
     */
    @JsonProperty("deleteTime")
    public String deleteTime() {
      return deleteTime;
    }

    /**
     * 自动同步
     */
    @JsonProperty("autoSync")
    public Boolean autoSync() {
      return autoSync;
    }

    /**
     * 是否同步第三方知识库根目录下的新增文件与文件夹
     */
    @JsonProperty("syncAll")
    public Boolean syncAll() {
      return syncAll;
    }

    /**
     * 外部读取 URL
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("externalReadUrl")
    public String externalReadUrl() {
      return externalReadUrl;
    }

    /**
     * 默认权限
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("defaultPermission")
    public Double defaultPermission() {
      return defaultPermission;
    }

    /**
     * API 服务器配置
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("apiServer")
    public DatasetsCollectionsDetailResDatasetApiServer apiServer() {
      return apiServer;
    }

    /**
     * 飞书服务器配置
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("feishuServer")
    public DatasetsCollectionsDetailResDatasetFeishuServer feishuServer() {
      return feishuServer;
    }

    /**
     * 语雀服务器配置
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("yuqueServer")
    public DatasetsCollectionsDetailResDatasetYuqueServer yuqueServer() {
      return yuqueServer;
    }

    /**
     * 钉钉知识库配置
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("dingtalkServer")
    public DatasetsCollectionsDetailResDatasetDingtalkServer dingtalkServer() {
      return dingtalkServer;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 文件信息
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResFile {
    @JsonProperty("filename")
    private String filename;

    @JsonProperty("contentLength")
    private Double contentLength;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResFile() {}

    /**
     * 文件名
     */
    @JsonProperty("filename")
    public String filename() {
      return filename;
    }

    /**
     * 文件长度
     */
    @JsonProperty("contentLength")
    public Double contentLength() {
      return contentLength;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  /**
   * 权限对象序列化后的 JSON 结构
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsDetailResPermission {
    @JsonProperty("role")
    private Long role;

    @JsonProperty("isOwner")
    private Boolean isOwner;

    @JsonProperty("hasManagePer")
    private Boolean hasManagePer;

    @JsonProperty("hasWritePer")
    private Boolean hasWritePer;

    @JsonProperty("hasReadPer")
    private Boolean hasReadPer;

    @JsonProperty("hasManageRole")
    private Boolean hasManageRole;

    @JsonProperty("hasWriteRole")
    private Boolean hasWriteRole;

    @JsonProperty("hasReadRole")
    private Boolean hasReadRole;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsDetailResPermission() {}

    /**
     * 权限角色值
     */
    @JsonProperty("role")
    public Long role() {
      return role;
    }

    /**
     * 是否为所有者
     */
    @JsonProperty("isOwner")
    public Boolean isOwner() {
      return isOwner;
    }

    /**
     * 是否拥有管理权限
     */
    @JsonProperty("hasManagePer")
    public Boolean hasManagePer() {
      return hasManagePer;
    }

    /**
     * 是否拥有写权限
     */
    @JsonProperty("hasWritePer")
    public Boolean hasWritePer() {
      return hasWritePer;
    }

    /**
     * 是否拥有读权限
     */
    @JsonProperty("hasReadPer")
    public Boolean hasReadPer() {
      return hasReadPer;
    }

    /**
     * 是否包含管理角色
     */
    @JsonProperty("hasManageRole")
    public Boolean hasManageRole() {
      return hasManageRole;
    }

    /**
     * 是否包含写角色
     */
    @JsonProperty("hasWriteRole")
    public Boolean hasWriteRole() {
      return hasWriteRole;
    }

    /**
     * 是否包含读角色
     */
    @JsonProperty("hasReadRole")
    public Boolean hasReadRole() {
      return hasReadRole;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }
}
