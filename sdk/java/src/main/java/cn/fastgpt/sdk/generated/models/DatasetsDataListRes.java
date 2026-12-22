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
 * DatasetsDataListRes represents the response payload for {@code datasets.data.list} (POST /core/dataset/data/v2/list).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsDataListRes {
  @JsonProperty("total")
  private Double total;

  @JsonProperty("list")
  private List<DatasetsDataListResListItem> list;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsDataListRes() {}

  @JsonProperty("total")
  public Double total() {
    return total;
  }

  @JsonProperty("list")
  public List<DatasetsDataListResListItem> list() {
    return list;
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
  public static final class DatasetsDataListResListItem {
    @JsonProperty("_id")
    private String id_;

    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("collectionId")
    private String collectionId;

    @JsonProperty("createTime")
    private String createTime;

    @JsonProperty("q")
    private String q;

    @JsonProperty("a")
    private String a;

    @JsonProperty("imageId")
    private String imageId;

    @JsonProperty("imageSize")
    private Double imageSize;

    @JsonProperty("imagePreviewUrl")
    private String imagePreviewUrl;

    @JsonProperty("chunkIndex")
    private Double chunkIndex;

    @JsonProperty("indexStatus")
    private String indexStatus;

    @JsonProperty("indexErrorMsg")
    private String indexErrorMsg;

    @JsonProperty("updated")
    private Boolean updated;

    @JsonProperty("pageStart")
    private Double pageStart;

    @JsonProperty("pageEnd")
    private Double pageEnd;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDataListResListItem() {}

    /**
     * 数据 ID
     */
    @JsonProperty("_id")
    public String id_() {
      return id_;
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
     * 数据创建时间；历史数据（无 createTime 字段）按 ObjectId 生成时间返回
     */
    @JsonProperty("createTime")
    public String createTime() {
      return createTime;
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
     * 图片大小（字节）
     */
    @JsonProperty("imageSize")
    public Double imageSize() {
      return imageSize;
    }

    /**
     * 图片预览 URL
     */
    @JsonProperty("imagePreviewUrl")
    public String imagePreviewUrl() {
      return imagePreviewUrl;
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
     * 是否已更新
     */
    @JsonProperty("updated")
    public Boolean updated() {
      return updated;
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
  }
}
