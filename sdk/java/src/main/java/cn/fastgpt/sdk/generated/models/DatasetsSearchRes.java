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
 * DatasetsSearchRes represents the response payload for {@code datasets.search} (POST /core/dataset/search).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsSearchRes {
  @JsonProperty("list")
  private List<DatasetsSearchResListItem> list;

  @JsonProperty("meta")
  private DatasetsSearchResMeta meta;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsSearchRes() {}

  /**
   * 合并排序后的知识库数据块
   */
  @JsonProperty("list")
  public List<DatasetsSearchResListItem> list() {
    return list;
  }

  @JsonProperty("meta")
  public DatasetsSearchResMeta meta() {
    return meta;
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsSearchResListItemScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsSearchResListItemScoreItem() {}

    /**
     * 评分类型
     * Allowed values: "embedding", "fullText", "reRank", "rrf", "unknown".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 评分值
     */
    @JsonProperty("value")
    public Double value() {
      return value;
    }

    /**
     * 索引
     */
    @JsonProperty("index")
    public Double index() {
      return index;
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
   * DatasetsSearchResListItemExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsSearchResListItemExternalSourcePluginNameVariant1 {
    @JsonProperty("en")
    private String en;

    @JsonProperty("zh-CN")
    private String zhCn;

    @JsonProperty("zh-Hant")
    private String zhHant;

    @JsonProperty("ko-KR")
    private String koKr;

    @JsonProperty("tr-TR")
    private String trTr;

    @JsonProperty("ar")
    private String ar;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsSearchResListItemExternalSourcePluginNameVariant1() {}

    @JsonProperty("en")
    public String en() {
      return en;
    }

    @JsonProperty("zh-CN")
    public String zhCn() {
      return zhCn;
    }

    @JsonProperty("zh-Hant")
    public String zhHant() {
      return zhHant;
    }

    @JsonProperty("ko-KR")
    public String koKr() {
      return koKr;
    }

    @JsonProperty("tr-TR")
    public String trTr() {
      return trTr;
    }

    @JsonProperty("ar")
    public String ar() {
      return ar;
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
   * 插件显示名称
   */
  public static final class DatasetsSearchResListItemExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public DatasetsSearchResListItemExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static DatasetsSearchResListItemExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new DatasetsSearchResListItemExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<DatasetsSearchResListItemExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, DatasetsSearchResListItemExternalSourcePluginNameVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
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
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsSearchResListItemExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsSearchResListItemExternalSourceCapabilities() {}

    /**
     * 允许回源读取引用分块
     */
    @JsonProperty("getChunks")
    public Boolean getChunks() {
      return getChunks;
    }

    /**
     * 允许预览文档
     */
    @JsonProperty("getDocument")
    public Boolean getDocument() {
      return getDocument;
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
   * 第三方知识库的文档、分块和可用回源能力
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsSearchResListItemExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private DatasetsSearchResListItemExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private DatasetsSearchResListItemExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsSearchResListItemExternalSource() {}

    /**
     * 远端文档 ID
     */
    @JsonProperty("documentId")
    public String documentId() {
      return documentId;
    }

    /**
     * 远端分块 ID
     */
    @JsonProperty("chunkId")
    public String chunkId() {
      return chunkId;
    }

    /**
     * 浏览器可直接打开的第三方 HTTP(S) 链接
     */
    @JsonProperty("sourceUrl")
    public String sourceUrl() {
      return sourceUrl;
    }

    /**
     * 插件显示名称
     */
    @JsonProperty("pluginName")
    public DatasetsSearchResListItemExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public DatasetsSearchResListItemExternalSourceCapabilities capabilities() {
      return capabilities;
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
   * 搜索数据响应项
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsSearchResListItem {
    @JsonProperty("q")
    private String q;

    @JsonProperty("a")
    private String a;

    @JsonProperty("imageId")
    private String imageId;

    @JsonProperty("id")
    private String id;

    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("collectionId")
    private String collectionId;

    @JsonProperty("imagePreivewUrl")
    private String imagePreivewUrl;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("sourceName")
    private String sourceName;

    @JsonProperty("sourceId")
    private String sourceId;

    @JsonProperty("chunkIndex")
    private Double chunkIndex;

    @JsonProperty("indexStatus")
    private String indexStatus;

    @JsonProperty("indexErrorMsg")
    private String indexErrorMsg;

    @JsonProperty("imageDescMap")
    private Map<String, String> imageDescMap;

    @JsonProperty("collectionType")
    private String collectionType;

    @JsonProperty("score")
    private List<DatasetsSearchResListItemScoreItem> score;

    @JsonProperty("metadata")
    private Map<String, Object> metadata;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("synonymMappings")
    private Map<String, String> synonymMappings;

    @JsonProperty("externalSource")
    private DatasetsSearchResListItemExternalSource externalSource;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsSearchResListItem() {}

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
    public String a() {
      return a;
    }

    /**
     * 图片 ID
     */
    @JsonProperty("imageId")
    public String imageId() {
      return imageId;
    }

    /**
     * 数据 ID（原生知识库为 ObjectId，外部知识库为稳定引用 ID）
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 数据集 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 集合 ID（原生知识库为 ObjectId，外部知识库为虚拟来源标识）
     */
    @JsonProperty("collectionId")
    public String collectionId() {
      return collectionId;
    }

    /**
     * 图片预览 URL
     */
    @JsonProperty("imagePreivewUrl")
    public String imagePreivewUrl() {
      return imagePreivewUrl;
    }

    /**
     * 更新时间
     */
    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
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
     * 块索引
     */
    @JsonProperty("chunkIndex")
    public Double chunkIndex() {
      return chunkIndex;
    }

    /**
     * 索引状态，字段缺失表示已索引的历史数据
     * Allowed values: "indexing", "indexed", "error", "rebuildIndexPending", "rebuildIndexRunning", "rebuildIndexFailed", "rebuildSynonymPending", "rebuildSynonymRunning", "rebuildSynonymFailed", "unknown".
     */
    @JsonProperty("indexStatus")
    public String indexStatus() {
      return indexStatus;
    }

    /**
     * 索引错误信息
     */
    @JsonProperty("indexErrorMsg")
    public String indexErrorMsg() {
      return indexErrorMsg;
    }

    /**
     * 图片描述映射
     */
    @JsonProperty("imageDescMap")
    public Map<String, String> imageDescMap() {
      return imageDescMap;
    }

    /**
     * 集合类型
     * Allowed values: "folder", "virtual", "file", "link", "externalFile", "apiFile", "images", "audio", "video".
     */
    @JsonProperty("collectionType")
    public String collectionType() {
      return collectionType;
    }

    /**
     * 评分列表
     */
    @JsonProperty("score")
    public List<DatasetsSearchResListItemScoreItem> score() {
      return score;
    }

    /**
     * 自定义元数据
     */
    @JsonProperty("metadata")
    public Map<String, Object> metadata() {
      return metadata;
    }

    /**
     * 检索排名
     */
    @JsonProperty("retrievalRank")
    public Double retrievalRank() {
      return retrievalRank;
    }

    /**
     * 分块或用户问题中出现的原词到标准词映射
     */
    @JsonProperty("synonymMappings")
    public Map<String, String> synonymMappings() {
      return synonymMappings;
    }

    /**
     * 第三方知识库的文档、分块和可用回源能力
     */
    @JsonProperty("externalSource")
    public DatasetsSearchResListItemExternalSource externalSource() {
      return externalSource;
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
  public static final class DatasetsSearchResMeta {
    @JsonProperty("durationMs")
    private Double durationMs;

    @JsonProperty("usingSimilarityFilter")
    private Boolean usingSimilarityFilter;

    @JsonProperty("usingReRank")
    private Boolean usingReRank;

    @JsonProperty("queryExtensionModelId")
    private String queryExtensionModelId;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsSearchResMeta() {}

    /**
     * 搜索耗时，毫秒
     */
    @JsonProperty("durationMs")
    public Double durationMs() {
      return durationMs;
    }

    /**
     * 本次是否实际启用相似度过滤
     */
    @JsonProperty("usingSimilarityFilter")
    public Boolean usingSimilarityFilter() {
      return usingSimilarityFilter;
    }

    /**
     * 本次是否实际执行重排
     */
    @JsonProperty("usingReRank")
    public Boolean usingReRank() {
      return usingReRank;
    }

    /**
     * 实际执行查询扩展的模型 ID
     */
    @JsonProperty("queryExtensionModelId")
    public String queryExtensionModelId() {
      return queryExtensionModelId;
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
