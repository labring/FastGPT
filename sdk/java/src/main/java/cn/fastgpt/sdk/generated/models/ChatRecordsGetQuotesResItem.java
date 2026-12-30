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
 * ChatRecordsGetQuotesResItem item returned by chat.records.getQuotes.
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ChatRecordsGetQuotesResItem {
  @JsonProperty("_id")
  private String id_;

  @JsonProperty("q")
  private String q;

  @JsonProperty("a")
  private String a;

  @JsonProperty("imagePreivewUrl")
  private String imagePreivewUrl;

  @JsonProperty("metadata")
  private ChatRecordsGetQuotesResItemMetadata metadata;

  @JsonProperty("history")
  private List<ChatRecordsGetQuotesResItemHistoryItem> history;

  @JsonProperty("updateTime")
  private String updateTime;

  @JsonProperty("index")
  private Long index;

  @JsonProperty("updated")
  private Boolean updated;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ChatRecordsGetQuotesResItem() {}

  /**
   * 数据 ID
   */
  @JsonProperty("_id")
  public String id_() {
    return id_;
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
   * 图片预览 URL
   */
  @JsonProperty("imagePreivewUrl")
  public String imagePreivewUrl() {
    return imagePreivewUrl;
  }

  /**
   * 音视频片段时间轴元数据
   */
  @JsonProperty("metadata")
  public ChatRecordsGetQuotesResItemMetadata metadata() {
    return metadata;
  }

  /**
   * 历史版本
   */
  @JsonProperty("history")
  public List<ChatRecordsGetQuotesResItemHistoryItem> history() {
    return history;
  }

  /**
   * 更新时间
   */
  @JsonProperty("updateTime")
  public String updateTime() {
    return updateTime;
  }

  /**
   * 块索引
   */
  @JsonProperty("index")
  public Long index() {
    return index;
  }

  /**
   * 是否已更新
   */
  @JsonProperty("updated")
  public Boolean updated() {
    return updated;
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

  /**
   * 音视频片段时间轴元数据
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsGetQuotesResItemMetadata {
    @JsonProperty("startSeconds")
    private Double startSeconds;

    @JsonProperty("endSeconds")
    private Double endSeconds;

    @JsonProperty("title")
    private String title;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetQuotesResItemMetadata() {}

    /**
     * 媒体片段起始秒数
     */
    @JsonProperty("startSeconds")
    public Double startSeconds() {
      return startSeconds;
    }

    /**
     * 媒体片段结束秒数
     */
    @JsonProperty("endSeconds")
    public Double endSeconds() {
      return endSeconds;
    }

    /**
     * 章节标题
     */
    @JsonProperty("title")
    public String title() {
      return title;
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
  public static final class ChatRecordsGetQuotesResItemHistoryItem {
    @JsonProperty("q")
    private String q;

    @JsonProperty("a")
    private String a;

    @JsonProperty("imageId")
    private String imageId;

    @JsonProperty("updateTime")
    private String updateTime;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetQuotesResItemHistoryItem() {}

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
     * 更新时间
     */
    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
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
