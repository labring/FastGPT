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
 * DatasetsDataDetailRes represents the response payload for {@code datasets.data.detail} (GET /core/dataset/data/detail).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsDataDetailRes {
  @JsonProperty("q")
  private String q;

  @JsonProperty("a")
  private String a;

  @JsonProperty("imageId")
  private String imageId;

  @JsonProperty("id")
  private String id;

  @JsonProperty("teamId")
  private String teamId;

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

  @JsonProperty("indexes")
  private List<DatasetsDataDetailResIndexesItem> indexes;

  @JsonProperty("indexStatus")
  private String indexStatus;

  @JsonProperty("indexErrorMsg")
  private String indexErrorMsg;

  @JsonProperty("imageDescMap")
  private Map<String, String> imageDescMap;

  @JsonProperty("isOwner")
  private Boolean isOwner;

  @JsonProperty("metadata")
  private Map<String, Object> metadata;

  @JsonProperty("pageStart")
  private Double pageStart;

  @JsonProperty("pageEnd")
  private Double pageEnd;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsDataDetailRes() {}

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
   * 数据 ID
   */
  @JsonProperty("id")
  public String id() {
    return id;
  }

  /**
   * 团队 ID
   */
  @JsonProperty("teamId")
  public String teamId() {
    return teamId;
  }

  /**
   * 数据集 ID
   */
  @JsonProperty("datasetId")
  public String datasetId() {
    return datasetId;
  }

  /**
   * 集合 ID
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
   * 向量索引
   */
  @JsonProperty("indexes")
  public List<DatasetsDataDetailResIndexesItem> indexes() {
    return indexes;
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
   * 是否为 owner
   */
  @JsonProperty("isOwner")
  public Boolean isOwner() {
    return isOwner;
  }

  /**
   * 自定义元数据
   */
  @JsonProperty("metadata")
  public Map<String, Object> metadata() {
    return metadata;
  }

  /**
   * 原始文件起始页码，无值为 null
   */
  @JsonProperty("pageStart")
  public Double pageStart() {
    return pageStart;
  }

  /**
   * 原始文件结束页码，无值为 null
   */
  @JsonProperty("pageEnd")
  public Double pageEnd() {
    return pageEnd;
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
  public static final class DatasetsDataDetailResIndexesItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("dataId")
    private String dataId;

    @JsonProperty("text")
    private String text;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDataDetailResIndexesItem() {}

    /**
     * 索引类型, 外部接口不需要传，都 custom，其他 type 是系统自动生成的
     * Allowed values: "default", "imageEmbedding", "summary", "question", "image", "custom", "unknown".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 向量库里数据 ID（可选），可用于相同索引不重复创建，节省一次向量更新
     */
    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    /**
     * 默认就是索引的文本内容，特殊的：
     * imageEmbedding - 图片的 objectKey/url
     */
    @JsonProperty("text")
    public String text() {
      return text;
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
