package cn.fastgpt.sdk.generated.models;

import cn.fastgpt.sdk.AuthProxy;
import cn.fastgpt.sdk.FileUpload;
import cn.fastgpt.sdk.JsonField;
import cn.fastgpt.sdk.transport.JsonCodec;
import cn.fastgpt.sdk.transport.MultipartPayloadSource;
import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonGetter;
import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.annotation.JsonSetter;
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
 * ChatRecordsListByAnchorRes represents the response payload for {@code chat.records.listByAnchor} (POST /core/chat/record/getRecords_v2).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ChatRecordsListByAnchorRes {
  @JsonProperty("hasMorePrev")
  private Boolean hasMorePrev;

  @JsonProperty("hasMoreNext")
  private Boolean hasMoreNext;

  @JsonProperty("list")
  private List<ChatRecordsListByAnchorResListItem> list;

  @JsonProperty("total")
  private Long total;

  @JsonProperty("prevCursor")
  private String prevCursor;

  @JsonProperty("nextCursor")
  private String nextCursor;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ChatRecordsListByAnchorRes() {}

  /**
   * 是否还有更多前置数据
   */
  @JsonProperty("hasMorePrev")
  public Boolean hasMorePrev() {
    return hasMorePrev;
  }

  /**
   * 是否还有更多后置数据
   */
  @JsonProperty("hasMoreNext")
  public Boolean hasMoreNext() {
    return hasMoreNext;
  }

  /**
   * 聊天记录列表，业务标识使用 dataId
   */
  @JsonProperty("list")
  public List<ChatRecordsListByAnchorResListItem> list() {
    return list;
  }

  @JsonProperty("total")
  public Long total() {
    return total;
  }

  /**
   * 向前翻页的 dataId，直接传入 prevId，服务端以 Human 定位轮次起点；无前页或当前列表为空时为 null
   */
  @JsonProperty("prevCursor")
  public String prevCursor() {
    return prevCursor;
  }

  /**
   * 向后翻页的 dataId，直接传入 nextId，服务端以 AI 定位轮次终点；无后页或当前列表为空时为 null
   */
  @JsonProperty("nextCursor")
  public String nextCursor() {
    return nextCursor;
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
  public static final class ChatRecordsListByAnchorResListItemHumanValueItemSelectAgentAskQuestionsItem {
    @JsonProperty("question")
    private String question;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanValueItemSelectAgentAskQuestionsItem() {}

    /**
     * 提问时的问题快照
     */
    @JsonProperty("question")
    public String question() {
      return question;
    }

    /**
     * 用户回答内容：选项文本或自定义回答；空字符串表示跳过
     */
    @JsonProperty("value")
    public String value() {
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

  /**
   * ChatRecordsListByAnchorResListItemHumanValueItemSelect AgentAsk variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanValueItemSelectAgentAsk {
    @JsonProperty("type")
    private String type;

    @JsonProperty("questions")
    private List<ChatRecordsListByAnchorResListItemHumanValueItemSelectAgentAskQuestionsItem> questions;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanValueItemSelectAgentAsk() {}

    /**
     * 问答输入类型
     * Fixed value: "agentAsk".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 按题目顺序保存的用户回答
     */
    @JsonProperty("questions")
    public List<ChatRecordsListByAnchorResListItemHumanValueItemSelectAgentAskQuestionsItem> questions() {
      return questions;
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
   * ChatRecordsListByAnchorResListItemHumanValueItemSelect WorkflowBuilderPreviewConfirm variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewConfirm {
    @JsonProperty("type")
    private String type;

    @JsonProperty("action")
    private String action;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewConfirm() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 确认方案并开始搭建
     * Fixed value: "confirm".
     */
    @JsonProperty("action")
    public String action() {
      return action;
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
   * ChatRecordsListByAnchorResListItemHumanValueItemSelect WorkflowBuilderPreviewCancel variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewCancel {
    @JsonProperty("type")
    private String type;

    @JsonProperty("action")
    private String action;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewCancel() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 取消本次搭建
     * Fixed value: "cancel".
     */
    @JsonProperty("action")
    public String action() {
      return action;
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
   * ChatRecordsListByAnchorResListItemHumanValueItemSelect WorkflowBuilderPreviewRevise variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewRevise {
    @JsonProperty("type")
    private String type;

    @JsonProperty("action")
    private String action;

    @JsonProperty("reviseText")
    private String reviseText;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewRevise() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 修改方案
     * Fixed value: "revise".
     */
    @JsonProperty("action")
    public String action() {
      return action;
    }

    /**
     * 修改方案的具体意见，不能为空
     */
    @JsonProperty("reviseText")
    public String reviseText() {
      return reviseText;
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

  public static final class ChatRecordsListByAnchorResListItemHumanValueItemSelect {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemHumanValueItemSelect(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemHumanValueItemSelect fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemHumanValueItemSelect(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isAgentAsk() {
      return rawJson != null && rawJson.isObject() && "agentAsk".equals(rawJson.path("type").asText("")) && !("confirm".equals(rawJson.path("action").asText(""))) && !("cancel".equals(rawJson.path("action").asText(""))) && !("revise".equals(rawJson.path("action").asText(""))) && rawJson.has("questions");
    }

    public Optional<ChatRecordsListByAnchorResListItemHumanValueItemSelectAgentAsk> asAgentAsk() {
      if (!isAgentAsk()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemHumanValueItemSelectAgentAsk.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreviewConfirm() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText("")) && "confirm".equals(rawJson.path("action").asText("")) && rawJson.has("action");
    }

    public Optional<ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewConfirm> asWorkflowBuilderPreviewConfirm() {
      if (!isWorkflowBuilderPreviewConfirm()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewConfirm.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreviewCancel() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText("")) && "cancel".equals(rawJson.path("action").asText("")) && rawJson.has("action");
    }

    public Optional<ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewCancel> asWorkflowBuilderPreviewCancel() {
      if (!isWorkflowBuilderPreviewCancel()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewCancel.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreviewRevise() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText("")) && "revise".equals(rawJson.path("action").asText("")) && rawJson.has("action") && rawJson.has("reviseText");
    }

    public Optional<ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewRevise> asWorkflowBuilderPreviewRevise() {
      if (!isWorkflowBuilderPreviewRevise()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemHumanValueItemSelectWorkflowBuilderPreviewRevise.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanValueItemText {
    @JsonProperty("content")
    private String content;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanValueItemText() {}

    @JsonProperty("content")
    public String content() {
      return content;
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
  public static final class ChatRecordsListByAnchorResListItemHumanValueItemFile {
    @JsonProperty("type")
    private String type;

    @JsonProperty("name")
    private String name;

    @JsonProperty("key")
    private String key;

    @JsonProperty("url")
    private String url;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanValueItemFile() {}

    /**
     * Allowed values: "image", "audio", "video", "document", "unknown", "file".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("key")
    public String key() {
      return key;
    }

    @JsonProperty("url")
    public String url() {
      return url;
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
  public static final class ChatRecordsListByAnchorResListItemHumanValueItem {
    @Deprecated
    @JsonProperty("askId")
    private String askId;

    @JsonProperty("select")
    private ChatRecordsListByAnchorResListItemHumanValueItemSelect select;

    @JsonProperty("text")
    private ChatRecordsListByAnchorResListItemHumanValueItemText text;

    @JsonProperty("file")
    private ChatRecordsListByAnchorResListItemHumanValueItemFile file;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanValueItem() {}

    /**
     * 旧版用户回复的交互关联 ID，保留兼容，新消息不再写入
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("askId")
    public String askId() {
      return askId;
    }

    @JsonProperty("select")
    public ChatRecordsListByAnchorResListItemHumanValueItemSelect select() {
      return select;
    }

    @JsonProperty("text")
    public ChatRecordsListByAnchorResListItemHumanValueItemText text() {
      return text;
    }

    @JsonProperty("file")
    public ChatRecordsListByAnchorResListItemHumanValueItemFile file() {
      return file;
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
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ScoreItem() {}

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
   * ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSourceCapabilities capabilities() {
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
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1 {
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

    private List<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ScoreItem> score;

    private Double legacyScore;

    @JsonProperty("metadata")
    private Map<String, Object> metadata;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("synonymMappings")
    private Map<String, String> synonymMappings;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSource externalSource;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1() {}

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
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1ExternalSource externalSource() {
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

  /**
   * ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSourceCapabilities capabilities() {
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
   * 音视频片段时间轴元数据
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2Metadata {
    @JsonProperty("startSeconds")
    private Double startSeconds;

    @JsonProperty("endSeconds")
    private Double endSeconds;

    @JsonProperty("title")
    private String title;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2Metadata() {}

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
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ScoreItem() {}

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
   * 搜索数据引用响应项（精简）
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2 {
    @JsonProperty("id")
    private String id;

    @JsonProperty("chunkIndex")
    private Double chunkIndex;

    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("collectionId")
    private String collectionId;

    @JsonProperty("collectionType")
    private String collectionType;

    @JsonProperty("sourceId")
    private String sourceId;

    @JsonProperty("sourceName")
    private String sourceName;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSource externalSource;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("q")
    private String q;

    @JsonProperty("metadata")
    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2Metadata metadata;

    private List<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ScoreItem> score;

    private Double legacyScore;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2() {}

    /**
     * 数据 ID（原生知识库为 ObjectId，外部知识库为稳定引用 ID）
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 块索引
     */
    @JsonProperty("chunkIndex")
    public Double chunkIndex() {
      return chunkIndex;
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
     * 集合类型
     * Allowed values: "folder", "virtual", "file", "link", "externalFile", "apiFile", "images", "audio", "video".
     */
    @JsonProperty("collectionType")
    public String collectionType() {
      return collectionType;
    }

    /**
     * 来源 ID
     */
    @JsonProperty("sourceId")
    public String sourceId() {
      return sourceId;
    }

    /**
     * 来源名称
     */
    @JsonProperty("sourceName")
    public String sourceName() {
      return sourceName;
    }

    /**
     * 第三方知识库的文档、分块和可用回源能力
     */
    @JsonProperty("externalSource")
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ExternalSource externalSource() {
      return externalSource;
    }

    /**
     * 检索排名
     */
    @JsonProperty("retrievalRank")
    public Double retrievalRank() {
      return retrievalRank;
    }

    /**
     * 历史快照或内存调试模式下的分块正文（新写入外部知识库不持久化正文）
     */
    @JsonProperty("q")
    public String q() {
      return q;
    }

    /**
     * 音视频片段时间轴元数据
     */
    @JsonProperty("metadata")
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2Metadata metadata() {
      return metadata;
    }

    /**
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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

  public static final class ChatRecordsListByAnchorResListItemHumanTotalQuoteListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemHumanTotalQuoteListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemHumanTotalQuoteListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemHumanTotalQuoteListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("q");
    }

    public Optional<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemHumanTotalQuoteListItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHumanToolCiteLinksItem {
    @JsonProperty("name")
    private String name;

    @JsonProperty("url")
    private String url;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanToolCiteLinksItem() {}

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("url")
    public String url() {
      return url;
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
  public static final class ChatRecordsListByAnchorResListItemHumanErrorText {
    @JsonProperty("moduleName")
    private String moduleName;

    @JsonProperty("errorText")
    private String errorText;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHumanErrorText() {}

    @JsonProperty("moduleName")
    public String moduleName() {
      return moduleName;
    }

    @JsonProperty("errorText")
    public String errorText() {
      return errorText;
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
   * ChatRecordsListByAnchorResListItem Human variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemHuman {
    @JsonProperty("obj")
    private String obj;

    @JsonProperty("value")
    private List<ChatRecordsListByAnchorResListItemHumanValueItem> value;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    @JsonProperty("useAgentSandbox")
    private Boolean useAgentSandbox;

    @JsonProperty("totalQuoteList")
    private List<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItem> totalQuoteList;

    @JsonProperty("toolCiteLinks")
    private List<ChatRecordsListByAnchorResListItemHumanToolCiteLinksItem> toolCiteLinks;

    @JsonProperty("errorText")
    private ChatRecordsListByAnchorResListItemHumanErrorText errorText;

    @Deprecated
    @JsonProperty("llmModuleAccount")
    private Double llmModuleAccount;

    @Deprecated
    @JsonProperty("historyPreviewLength")
    private Double historyPreviewLength;

    @JsonProperty("_id")
    private String id_;

    @JsonProperty("dataId")
    private String dataId;

    @Deprecated
    @JsonProperty("id")
    private String id;

    @JsonProperty("time")
    private String time;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemHuman() {}

    /**
     * Fixed value: "Human".
     */
    @JsonProperty("obj")
    public String obj() {
      return obj;
    }

    @JsonProperty("value")
    public List<ChatRecordsListByAnchorResListItemHumanValueItem> value() {
      return value;
    }

    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
    }

    @JsonProperty("useAgentSandbox")
    public Boolean useAgentSandbox() {
      return useAgentSandbox;
    }

    @JsonProperty("totalQuoteList")
    public List<ChatRecordsListByAnchorResListItemHumanTotalQuoteListItem> totalQuoteList() {
      return totalQuoteList;
    }

    @JsonProperty("toolCiteLinks")
    public List<ChatRecordsListByAnchorResListItemHumanToolCiteLinksItem> toolCiteLinks() {
      return toolCiteLinks;
    }

    @JsonProperty("errorText")
    public ChatRecordsListByAnchorResListItemHumanErrorText errorText() {
      return errorText;
    }

    /**
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("llmModuleAccount")
    public Double llmModuleAccount() {
      return llmModuleAccount;
    }

    /**
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("historyPreviewLength")
    public Double historyPreviewLength() {
      return historyPreviewLength;
    }

    /**
     * ObjectId
     */
    @JsonProperty("_id")
    public String id_() {
      return id_;
    }

    /**
     * 聊天业务标识，用于消息详情、反馈及轮次关联，推荐使用此字段
     */
    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    /**
     * 兼容旧客户端的 dataId 别名；已弃用，请使用 dataId
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("time")
    public String time() {
      return time;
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
  public static final class ChatRecordsListByAnchorResListItemSystemValueItemText {
    @JsonProperty("content")
    private String content;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemValueItemText() {}

    @JsonProperty("content")
    public String content() {
      return content;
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
  public static final class ChatRecordsListByAnchorResListItemSystemValueItem {
    @JsonProperty("text")
    private ChatRecordsListByAnchorResListItemSystemValueItemText text;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemValueItem() {}

    @JsonProperty("text")
    public ChatRecordsListByAnchorResListItemSystemValueItemText text() {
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ScoreItem() {}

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
   * ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSourceCapabilities capabilities() {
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
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1 {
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

    private List<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ScoreItem> score;

    private Double legacyScore;

    @JsonProperty("metadata")
    private Map<String, Object> metadata;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("synonymMappings")
    private Map<String, String> synonymMappings;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSource externalSource;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1() {}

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
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1ExternalSource externalSource() {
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

  /**
   * ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSourceCapabilities capabilities() {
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
   * 音视频片段时间轴元数据
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2Metadata {
    @JsonProperty("startSeconds")
    private Double startSeconds;

    @JsonProperty("endSeconds")
    private Double endSeconds;

    @JsonProperty("title")
    private String title;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2Metadata() {}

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
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ScoreItem() {}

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
   * 搜索数据引用响应项（精简）
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2 {
    @JsonProperty("id")
    private String id;

    @JsonProperty("chunkIndex")
    private Double chunkIndex;

    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("collectionId")
    private String collectionId;

    @JsonProperty("collectionType")
    private String collectionType;

    @JsonProperty("sourceId")
    private String sourceId;

    @JsonProperty("sourceName")
    private String sourceName;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSource externalSource;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("q")
    private String q;

    @JsonProperty("metadata")
    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2Metadata metadata;

    private List<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ScoreItem> score;

    private Double legacyScore;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2() {}

    /**
     * 数据 ID（原生知识库为 ObjectId，外部知识库为稳定引用 ID）
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 块索引
     */
    @JsonProperty("chunkIndex")
    public Double chunkIndex() {
      return chunkIndex;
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
     * 集合类型
     * Allowed values: "folder", "virtual", "file", "link", "externalFile", "apiFile", "images", "audio", "video".
     */
    @JsonProperty("collectionType")
    public String collectionType() {
      return collectionType;
    }

    /**
     * 来源 ID
     */
    @JsonProperty("sourceId")
    public String sourceId() {
      return sourceId;
    }

    /**
     * 来源名称
     */
    @JsonProperty("sourceName")
    public String sourceName() {
      return sourceName;
    }

    /**
     * 第三方知识库的文档、分块和可用回源能力
     */
    @JsonProperty("externalSource")
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ExternalSource externalSource() {
      return externalSource;
    }

    /**
     * 检索排名
     */
    @JsonProperty("retrievalRank")
    public Double retrievalRank() {
      return retrievalRank;
    }

    /**
     * 历史快照或内存调试模式下的分块正文（新写入外部知识库不持久化正文）
     */
    @JsonProperty("q")
    public String q() {
      return q;
    }

    /**
     * 音视频片段时间轴元数据
     */
    @JsonProperty("metadata")
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2Metadata metadata() {
      return metadata;
    }

    /**
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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

  public static final class ChatRecordsListByAnchorResListItemSystemTotalQuoteListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemSystemTotalQuoteListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemSystemTotalQuoteListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemSystemTotalQuoteListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("q");
    }

    public Optional<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemSystemTotalQuoteListItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemSystemToolCiteLinksItem {
    @JsonProperty("name")
    private String name;

    @JsonProperty("url")
    private String url;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemToolCiteLinksItem() {}

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("url")
    public String url() {
      return url;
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
  public static final class ChatRecordsListByAnchorResListItemSystemErrorText {
    @JsonProperty("moduleName")
    private String moduleName;

    @JsonProperty("errorText")
    private String errorText;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystemErrorText() {}

    @JsonProperty("moduleName")
    public String moduleName() {
      return moduleName;
    }

    @JsonProperty("errorText")
    public String errorText() {
      return errorText;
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
   * ChatRecordsListByAnchorResListItem System variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemSystem {
    @JsonProperty("obj")
    private String obj;

    @JsonProperty("value")
    private List<ChatRecordsListByAnchorResListItemSystemValueItem> value;

    @JsonProperty("useAgentSandbox")
    private Boolean useAgentSandbox;

    @JsonProperty("totalQuoteList")
    private List<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItem> totalQuoteList;

    @JsonProperty("toolCiteLinks")
    private List<ChatRecordsListByAnchorResListItemSystemToolCiteLinksItem> toolCiteLinks;

    @JsonProperty("errorText")
    private ChatRecordsListByAnchorResListItemSystemErrorText errorText;

    @Deprecated
    @JsonProperty("llmModuleAccount")
    private Double llmModuleAccount;

    @Deprecated
    @JsonProperty("historyPreviewLength")
    private Double historyPreviewLength;

    @JsonProperty("_id")
    private String id_;

    @JsonProperty("dataId")
    private String dataId;

    @Deprecated
    @JsonProperty("id")
    private String id;

    @JsonProperty("time")
    private String time;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemSystem() {}

    /**
     * Fixed value: "System".
     */
    @JsonProperty("obj")
    public String obj() {
      return obj;
    }

    @JsonProperty("value")
    public List<ChatRecordsListByAnchorResListItemSystemValueItem> value() {
      return value;
    }

    @JsonProperty("useAgentSandbox")
    public Boolean useAgentSandbox() {
      return useAgentSandbox;
    }

    @JsonProperty("totalQuoteList")
    public List<ChatRecordsListByAnchorResListItemSystemTotalQuoteListItem> totalQuoteList() {
      return totalQuoteList;
    }

    @JsonProperty("toolCiteLinks")
    public List<ChatRecordsListByAnchorResListItemSystemToolCiteLinksItem> toolCiteLinks() {
      return toolCiteLinks;
    }

    @JsonProperty("errorText")
    public ChatRecordsListByAnchorResListItemSystemErrorText errorText() {
      return errorText;
    }

    /**
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("llmModuleAccount")
    public Double llmModuleAccount() {
      return llmModuleAccount;
    }

    /**
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("historyPreviewLength")
    public Double historyPreviewLength() {
      return historyPreviewLength;
    }

    /**
     * ObjectId
     */
    @JsonProperty("_id")
    public String id_() {
      return id_;
    }

    /**
     * 聊天业务标识，用于消息详情、反馈及轮次关联，推荐使用此字段
     */
    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    /**
     * 兼容旧客户端的 dataId 别名；已弃用，请使用 dataId
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("time")
    public String time() {
      return time;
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
   * 服务端追加的隐藏 User 指令，按原顺序恢复，不重置历史
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemUserMessage {
    @JsonProperty("content")
    private String content;

    @JsonProperty("source")
    private String source;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemUserMessage() {}

    @JsonProperty("content")
    public String content() {
      return content;
    }

    /**
     * Fixed value: "server".
     */
    @JsonProperty("source")
    public String source() {
      return source;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectAgentAskQuestionsItem {
    @JsonProperty("question")
    private String question;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectAgentAskQuestionsItem() {}

    /**
     * 提问时的问题快照
     */
    @JsonProperty("question")
    public String question() {
      return question;
    }

    /**
     * 用户回答内容：选项文本或自定义回答；空字符串表示跳过
     */
    @JsonProperty("value")
    public String value() {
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

  /**
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect AgentAsk variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectAgentAsk {
    @JsonProperty("type")
    private String type;

    @JsonProperty("questions")
    private List<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectAgentAskQuestionsItem> questions;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectAgentAsk() {}

    /**
     * 问答输入类型
     * Fixed value: "agentAsk".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 按题目顺序保存的用户回答
     */
    @JsonProperty("questions")
    public List<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectAgentAskQuestionsItem> questions() {
      return questions;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect WorkflowBuilderPreviewConfirm variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewConfirm {
    @JsonProperty("type")
    private String type;

    @JsonProperty("action")
    private String action;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewConfirm() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 确认方案并开始搭建
     * Fixed value: "confirm".
     */
    @JsonProperty("action")
    public String action() {
      return action;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect WorkflowBuilderPreviewCancel variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewCancel {
    @JsonProperty("type")
    private String type;

    @JsonProperty("action")
    private String action;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewCancel() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 取消本次搭建
     * Fixed value: "cancel".
     */
    @JsonProperty("action")
    public String action() {
      return action;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect WorkflowBuilderPreviewRevise variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewRevise {
    @JsonProperty("type")
    private String type;

    @JsonProperty("action")
    private String action;

    @JsonProperty("reviseText")
    private String reviseText;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewRevise() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 修改方案
     * Fixed value: "revise".
     */
    @JsonProperty("action")
    public String action() {
      return action;
    }

    /**
     * 修改方案的具体意见，不能为空
     */
    @JsonProperty("reviseText")
    public String reviseText() {
      return reviseText;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isAgentAsk() {
      return rawJson != null && rawJson.isObject() && "agentAsk".equals(rawJson.path("type").asText("")) && !("confirm".equals(rawJson.path("action").asText(""))) && !("cancel".equals(rawJson.path("action").asText(""))) && !("revise".equals(rawJson.path("action").asText(""))) && rawJson.has("questions");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectAgentAsk> asAgentAsk() {
      if (!isAgentAsk()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectAgentAsk.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreviewConfirm() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText("")) && "confirm".equals(rawJson.path("action").asText("")) && rawJson.has("action");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewConfirm> asWorkflowBuilderPreviewConfirm() {
      if (!isWorkflowBuilderPreviewConfirm()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewConfirm.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreviewCancel() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText("")) && "cancel".equals(rawJson.path("action").asText("")) && rawJson.has("action");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewCancel> asWorkflowBuilderPreviewCancel() {
      if (!isWorkflowBuilderPreviewCancel()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewCancel.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreviewRevise() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText("")) && "revise".equals(rawJson.path("action").asText("")) && rawJson.has("action") && rawJson.has("reviseText");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewRevise> asWorkflowBuilderPreviewRevise() {
      if (!isWorkflowBuilderPreviewRevise()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelectWorkflowBuilderPreviewRevise.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem Select variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelect {
    @JsonProperty("type")
    private String type;

    @JsonProperty("select")
    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect select;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelect() {}

    /**
     * Fixed value: "select".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("select")
    public ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelectSelect select() {
      return select;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem Text variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemText {
    @JsonProperty("type")
    private String type;

    @JsonProperty("text")
    private String text;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemText() {}

    /**
     * Fixed value: "text".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("text")
    public String text() {
      return text;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemImageUrlImageUrl {
    @JsonProperty("url")
    private String url;

    @JsonProperty("detail")
    private String detail;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemImageUrlImageUrl() {}

    @JsonProperty("url")
    public String url() {
      return url;
    }

    /**
     * Allowed values: "auto", "low", "high".
     */
    @JsonProperty("detail")
    public String detail() {
      return detail;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem ImageUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemImageUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("image_url")
    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemImageUrlImageUrl imageUrl;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemImageUrl() {}

    /**
     * Fixed value: "image_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("image_url")
    public ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemImageUrlImageUrl imageUrl() {
      return imageUrl;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemInputAudioInputAudio {
    @JsonProperty("data")
    private String data;

    @JsonProperty("format")
    private String format;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemInputAudioInputAudio() {}

    @JsonProperty("data")
    public String data() {
      return data;
    }

    /**
     * 已知音频格式；未知时省略，由模型接口处理音频内容
     * Allowed values: "mp3", "wav", "ogg", "m4a", "amr", "mpga".
     */
    @JsonProperty("format")
    public String format() {
      return format;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem InputAudio variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemInputAudio {
    @JsonProperty("type")
    private String type;

    @JsonProperty("input_audio")
    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemInputAudioInputAudio inputAudio;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemInputAudio() {}

    /**
     * Fixed value: "input_audio".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("input_audio")
    public ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemInputAudioInputAudio inputAudio() {
      return inputAudio;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemVideoUrlVideoUrl {
    @JsonProperty("url")
    private String url;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemVideoUrlVideoUrl() {}

    @JsonProperty("url")
    public String url() {
      return url;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem VideoUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemVideoUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("video_url")
    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemVideoUrlVideoUrl videoUrl;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemVideoUrl() {}

    /**
     * Fixed value: "video_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("video_url")
    public ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemVideoUrlVideoUrl videoUrl() {
      return videoUrl;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFileFile {
    @JsonProperty("file_data")
    private String fileData;

    @JsonProperty("file_id")
    private String fileId;

    @JsonProperty("filename")
    private String filename;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFileFile() {}

    @JsonProperty("file_data")
    public String fileData() {
      return fileData;
    }

    @JsonProperty("file_id")
    public String fileId() {
      return fileId;
    }

    @JsonProperty("filename")
    public String filename() {
      return filename;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem File variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFile {
    @JsonProperty("type")
    private String type;

    @JsonProperty("file")
    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFileFile file;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFile() {}

    /**
     * Fixed value: "file".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("file")
    public ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFileFile file() {
      return file;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem FileUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFileUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("name")
    private String name;

    @JsonProperty("url")
    private String url;

    @JsonProperty("fileType")
    private String fileType;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFileUrl() {}

    /**
     * Fixed value: "file_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("url")
    public String url() {
      return url;
    }

    /**
     * Allowed values: "audio", "video", "document", "unknown", "file".
     */
    @JsonProperty("fileType")
    public String fileType() {
      return fileType;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isSelect() {
      return rawJson != null && rawJson.isObject() && "select".equals(rawJson.path("type").asText("")) && rawJson.has("select");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelect> asSelect() {
      if (!isSelect()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemSelect.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isText() {
      return rawJson != null && rawJson.isObject() && "text".equals(rawJson.path("type").asText("")) && rawJson.has("text");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemText> asText() {
      if (!isText()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemText.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isImageUrl() {
      return rawJson != null && rawJson.isObject() && "image_url".equals(rawJson.path("type").asText("")) && rawJson.has("image_url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemImageUrl> asImageUrl() {
      if (!isImageUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemImageUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isInputAudio() {
      return rawJson != null && rawJson.isObject() && "input_audio".equals(rawJson.path("type").asText("")) && rawJson.has("input_audio");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemInputAudio> asInputAudio() {
      if (!isInputAudio()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemInputAudio.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVideoUrl() {
      return rawJson != null && rawJson.isObject() && "video_url".equals(rawJson.path("type").asText("")) && rawJson.has("video_url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemVideoUrl> asVideoUrl() {
      if (!isVideoUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemVideoUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isFile() {
      return rawJson != null && rawJson.isObject() && "file".equals(rawJson.path("type").asText("")) && rawJson.has("file");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFile> asFile() {
      if (!isFile()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFile.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isFileUrl() {
      return rawJson != null && rawJson.isObject() && "file_url".equals(rawJson.path("type").asText("")) && rawJson.has("url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFileUrl> asFileUrl() {
      if (!isFileUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItemFileUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContextContent {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemInputContextContent(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemInputContextContent fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemInputContextContent(rawJson);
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

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem> list() {
      return asList().orElse(null);
    }
  }

  /**
   * 本轮实际消费的 Human 改写输入，保留技能、时间、文件等上下文，不保存历史快照
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInputContext {
    @JsonProperty("content")
    private ChatRecordsListByAnchorResListItemAiValueItemInputContextContent content;

    @JsonProperty("name")
    private String name;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInputContext() {}

    @JsonProperty("content")
    public ChatRecordsListByAnchorResListItemAiValueItemInputContextContent content() {
      return content;
    }

    @JsonProperty("name")
    public String name() {
      return name;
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
   * 子 Agent 工具恢复完成后回填的执行引用指针
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemSubAgentRef {
    @JsonProperty("subSessionId")
    private Object subSessionId;

    @JsonProperty("runSeq")
    private Long runSeq;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemSubAgentRef() {}

    /**
     * 子 Agent 会话 ID（同时作为 resumeAgentId 续跑凭证）
     */
    @JsonProperty("subSessionId")
    public Object subSessionId() {
      return subSessionId;
    }

    /**
     * 本次工具调用对应的子 Agent 单调运行轮次号
     */
    @JsonProperty("runSeq")
    public Long runSeq() {
      return runSeq;
    }

    /**
     * 本次子 Agent 调用的运行状态
     * Allowed values: "completed", "failed", "stopped", "unknown".
     */
    @JsonProperty("status")
    public String status() {
      return status;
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
   * ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItem Text variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemText {
    @JsonProperty("type")
    private String type;

    @JsonProperty("text")
    private String text;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemText() {}

    /**
     * Fixed value: "text".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("text")
    public String text() {
      return text;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemImageUrlImageUrl {
    @JsonProperty("url")
    private String url;

    @JsonProperty("detail")
    private String detail;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemImageUrlImageUrl() {}

    @JsonProperty("url")
    public String url() {
      return url;
    }

    /**
     * Allowed values: "auto", "low", "high".
     */
    @JsonProperty("detail")
    public String detail() {
      return detail;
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
   * ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItem ImageUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemImageUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("image_url")
    private ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemImageUrlImageUrl imageUrl;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemImageUrl() {}

    /**
     * Fixed value: "image_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("image_url")
    public ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemImageUrlImageUrl imageUrl() {
      return imageUrl;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isText() {
      return rawJson != null && rawJson.isObject() && "text".equals(rawJson.path("type").asText("")) && rawJson.has("text");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemText> asText() {
      if (!isText()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemText.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isImageUrl() {
      return rawJson != null && rawJson.isObject() && "image_url".equals(rawJson.path("type").asText("")) && rawJson.has("image_url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemImageUrl> asImageUrl() {
      if (!isImageUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItemImageUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItem {
    @JsonProperty("id")
    private String id;

    @JsonProperty("response")
    private String response;

    @JsonProperty("subAgentRef")
    private ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemSubAgentRef subAgentRef;

    @JsonProperty("content")
    private List<ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItem> content;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItem() {}

    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("response")
    public String response() {
      return response;
    }

    /**
     * 子 Agent 工具恢复完成后回填的执行引用指针
     */
    @JsonProperty("subAgentRef")
    public ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemSubAgentRef subAgentRef() {
      return subAgentRef;
    }

    /**
     * 子工具恢复时返回给模型的结构化内容
     */
    @JsonProperty("content")
    public List<ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItemContentItem> content() {
      return content;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemText {
    @JsonProperty("content")
    private String content;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemText() {}

    @JsonProperty("content")
    public String content() {
      return content;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemReasoning {
    @JsonProperty("content")
    private String content;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemReasoning() {}

    @JsonProperty("content")
    public String content() {
      return content;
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
   * ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItem Text variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemText {
    @JsonProperty("type")
    private String type;

    @JsonProperty("text")
    private String text;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemText() {}

    /**
     * Fixed value: "text".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("text")
    public String text() {
      return text;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemImageUrlImageUrl {
    @JsonProperty("url")
    private String url;

    @JsonProperty("detail")
    private String detail;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemImageUrlImageUrl() {}

    @JsonProperty("url")
    public String url() {
      return url;
    }

    /**
     * Allowed values: "auto", "low", "high".
     */
    @JsonProperty("detail")
    public String detail() {
      return detail;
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
   * ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItem ImageUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemImageUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("image_url")
    private ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemImageUrlImageUrl imageUrl;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemImageUrl() {}

    /**
     * Fixed value: "image_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("image_url")
    public ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemImageUrlImageUrl imageUrl() {
      return imageUrl;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isText() {
      return rawJson != null && rawJson.isObject() && "text".equals(rawJson.path("type").asText("")) && rawJson.has("text");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemText> asText() {
      if (!isText()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemText.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isImageUrl() {
      return rawJson != null && rawJson.isObject() && "image_url".equals(rawJson.path("type").asText("")) && rawJson.has("image_url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemImageUrl> asImageUrl() {
      if (!isImageUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItemImageUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 子 Agent 工具执行引用指针，用于按轮懒加载执行过程与跨轮续跑
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolsItemSubAgentRef {
    @JsonProperty("subSessionId")
    private Object subSessionId;

    @JsonProperty("runSeq")
    private Long runSeq;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolsItemSubAgentRef() {}

    /**
     * 子 Agent 会话 ID（同时作为 resumeAgentId 续跑凭证）
     */
    @JsonProperty("subSessionId")
    public Object subSessionId() {
      return subSessionId;
    }

    /**
     * 本次工具调用对应的子 Agent 单调运行轮次号
     */
    @JsonProperty("runSeq")
    public Long runSeq() {
      return runSeq;
    }

    /**
     * 本次子 Agent 调用的运行状态
     * Allowed values: "completed", "failed", "stopped", "unknown".
     */
    @JsonProperty("status")
    public String status() {
      return status;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolsItem {
    @JsonProperty("id")
    private String id;

    @JsonProperty("toolName")
    private String toolName;

    @JsonProperty("toolAvatar")
    private String toolAvatar;

    @JsonProperty("params")
    private String params;

    @JsonProperty("response")
    private String response;

    @JsonProperty("content")
    private List<ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItem> content;

    @JsonProperty("subAgentRef")
    private ChatRecordsListByAnchorResListItemAiValueItemToolsItemSubAgentRef subAgentRef;

    @JsonProperty("hideDetails")
    private Boolean hideDetails;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    @JsonProperty("internalOnly")
    private Boolean internalOnly;

    @JsonProperty("functionName")
    private String functionName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolsItem() {}

    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("toolName")
    public String toolName() {
      return toolName;
    }

    @JsonProperty("toolAvatar")
    public String toolAvatar() {
      return toolAvatar;
    }

    @JsonProperty("params")
    public String params() {
      return params;
    }

    @JsonProperty("response")
    public String response() {
      return response;
    }

    /**
     * 工具实际返回给模型的结构化内容
     */
    @JsonProperty("content")
    public List<ChatRecordsListByAnchorResListItemAiValueItemToolsItemContentItem> content() {
      return content;
    }

    /**
     * 子 Agent 工具执行引用指针，用于按轮懒加载执行过程与跨轮续跑
     */
    @JsonProperty("subAgentRef")
    public ChatRecordsListByAnchorResListItemAiValueItemToolsItemSubAgentRef subAgentRef() {
      return subAgentRef;
    }

    /**
     * 仅展示工具信息，不提供参数或响应详情
     */
    @JsonProperty("hideDetails")
    public Boolean hideDetails() {
      return hideDetails;
    }

    /**
     * 隐藏内部工具展示，仍保留模型上下文
     */
    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
    }

    /**
     * 内部目录工具上下文，仅供服务端恢复，对外移除详情
     */
    @JsonProperty("internalOnly")
    public Boolean internalOnly() {
      return internalOnly;
    }

    @JsonProperty("functionName")
    public String functionName() {
      return functionName;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemSkillsItem {
    @JsonProperty("id")
    private String id;

    @JsonProperty("skillName")
    private String skillName;

    @JsonProperty("skillAvatar")
    private String skillAvatar;

    @JsonProperty("description")
    private String description;

    @JsonProperty("skillMdPath")
    private String skillMdPath;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemSkillsItem() {}

    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("skillName")
    public String skillName() {
      return skillName;
    }

    @JsonProperty("skillAvatar")
    public String skillAvatar() {
      return skillAvatar;
    }

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("skillMdPath")
    public String skillMdPath() {
      return skillMdPath;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelectParamsUserSelectOptionsItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelectParamsUserSelectOptionsItem() {}

    @JsonProperty("key")
    public String key() {
      return key;
    }

    @JsonProperty("value")
    public String value() {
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelectParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("userSelectOptions")
    private List<ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelectParamsUserSelectOptionsItem> userSelectOptions;

    @JsonProperty("userSelectedVal")
    private String userSelectedVal;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelectParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("userSelectOptions")
    public List<ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelectParamsUserSelectOptionsItem> userSelectOptions() {
      return userSelectOptions;
    }

    @JsonProperty("userSelectedVal")
    public String userSelectedVal() {
      return userSelectedVal;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInteractive UserSelect variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelect {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelectParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelect() {}

    /**
     * Fixed value: "userSelect".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelectParams params() {
      return params;
    }

    /**
     * 服务端签发的不透明交互 ID
     */
    @JsonProperty("interruptId")
    public String interruptId() {
      return interruptId;
    }

    /**
     * 卡片展示状态
     * Allowed values: "pending", "submitted", "expired".
     */
    @JsonProperty("status")
    public String status() {
      return status;
    }

    /**
     * 产生该交互的来源节点名称
     */
    @JsonProperty("nodeName")
    public String nodeName() {
      return nodeName;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParamsInputFormItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParamsInputFormItemListItem() {}

    @JsonProperty("label")
    public String label() {
      return label;
    }

    @JsonProperty("value")
    public String value() {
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParamsInputFormItem {
    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("canSelectFile")
    private Boolean canSelectFile;

    @JsonProperty("canSelectImg")
    private Boolean canSelectImg;

    @JsonProperty("canSelectVideo")
    private Boolean canSelectVideo;

    @JsonProperty("canSelectAudio")
    private Boolean canSelectAudio;

    @JsonProperty("canSelectCustomFileExtension")
    private Boolean canSelectCustomFileExtension;

    @JsonProperty("customFileExtensionList")
    private List<String> customFileExtensionList;

    @JsonProperty("type")
    private String type;

    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private Object value;

    @JsonProperty("description")
    private String description;

    @JsonProperty("defaultValue")
    private Object defaultValue;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("timeGranularity")
    private String timeGranularity;

    @JsonProperty("timeRangeStart")
    private String timeRangeStart;

    @JsonProperty("timeRangeEnd")
    private String timeRangeEnd;

    @JsonProperty("maxLength")
    private Double maxLength;

    @JsonProperty("minLength")
    private Double minLength;

    @JsonProperty("max")
    private Double max;

    @JsonProperty("min")
    private Double min;

    @JsonProperty("list")
    private List<ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParamsInputFormItemListItem> list;

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParamsInputFormItem() {}

    /**
     * 单次对话允许选择的最大文件数量
     */
    @JsonProperty("maxFiles")
    public Long maxFiles() {
      return maxFiles;
    }

    /**
     * 是否允许在对话中选择普通文件
     */
    @JsonProperty("canSelectFile")
    public Boolean canSelectFile() {
      return canSelectFile;
    }

    /**
     * 是否允许在对话中选择图片
     */
    @JsonProperty("canSelectImg")
    public Boolean canSelectImg() {
      return canSelectImg;
    }

    /**
     * 是否允许在对话中选择视频
     */
    @JsonProperty("canSelectVideo")
    public Boolean canSelectVideo() {
      return canSelectVideo;
    }

    /**
     * 是否允许在对话中选择音频
     */
    @JsonProperty("canSelectAudio")
    public Boolean canSelectAudio() {
      return canSelectAudio;
    }

    /**
     * 是否允许选择自定义扩展名的文件
     */
    @JsonProperty("canSelectCustomFileExtension")
    public Boolean canSelectCustomFileExtension() {
      return canSelectCustomFileExtension;
    }

    /**
     * 允许选择的自定义文件扩展名列表
     */
    @JsonProperty("customFileExtensionList")
    public List<String> customFileExtensionList() {
      return customFileExtensionList;
    }

    /**
     * Allowed values: "reference", "input", "textarea", "numberInput", "switch", "select", "multipleSelect", "JSONEditor", "addInputParam", "customVariable", "selectApp", "selectLLMModel", "settingLLMModel", "selectDataset", "selectDatasetParamsModal", "settingDatasetQuotePrompt", "hidden", "custom", "selectSkill", "selectTool", "fileSelect", "timePointSelect", "timeRangeSelect", "password", "datasetTagFilter", "off", "agentGenerated".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("key")
    public String key() {
      return key;
    }

    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 当前填写值
     */
    @JsonProperty("value")
    public Object value() {
      return value;
    }

    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 默认值
     */
    @JsonProperty("defaultValue")
    public Object defaultValue() {
      return defaultValue;
    }

    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * Allowed values: "day", "hour", "minute", "second".
     */
    @JsonProperty("timeGranularity")
    public String timeGranularity() {
      return timeGranularity;
    }

    @JsonProperty("timeRangeStart")
    public String timeRangeStart() {
      return timeRangeStart;
    }

    @JsonProperty("timeRangeEnd")
    public String timeRangeEnd() {
      return timeRangeEnd;
    }

    @JsonProperty("maxLength")
    public Double maxLength() {
      return maxLength;
    }

    @JsonProperty("minLength")
    public Double minLength() {
      return minLength;
    }

    @JsonProperty("max")
    public Double max() {
      return max;
    }

    @JsonProperty("min")
    public Double min() {
      return min;
    }

    @JsonProperty("list")
    public List<ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParamsInputFormItemListItem> list() {
      return list;
    }

    @JsonProperty("canLocalUpload")
    public Boolean canLocalUpload() {
      return canLocalUpload;
    }

    @JsonProperty("canUrlUpload")
    public Boolean canUrlUpload() {
      return canUrlUpload;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("inputForm")
    private List<ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParamsInputFormItem> inputForm;

    @Deprecated
    @JsonProperty("submitted")
    private Boolean submitted;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("inputForm")
    public List<ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParamsInputFormItem> inputForm() {
      return inputForm;
    }

    /**
     * 已弃用的只读兼容字段：当卡片 status !== "pending" 时在出站边界自动派生为 true，数据库不双写；请迁移使用顶层 status
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("submitted")
    public Boolean submitted() {
      return submitted;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInteractive UserInput variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInput {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInput() {}

    /**
     * Fixed value: "userInput".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInputParams params() {
      return params;
    }

    /**
     * 服务端签发的不透明交互 ID
     */
    @JsonProperty("interruptId")
    public String interruptId() {
      return interruptId;
    }

    /**
     * 卡片展示状态
     * Allowed values: "pending", "submitted", "expired".
     */
    @JsonProperty("status")
    public String status() {
      return status;
    }

    /**
     * 产生该交互的来源节点名称
     */
    @JsonProperty("nodeName")
    public String nodeName() {
      return nodeName;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractivePaymentPauseParams {
    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractivePaymentPauseParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInteractive PaymentPause variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractivePaymentPause {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatRecordsListByAnchorResListItemAiValueItemInteractivePaymentPauseParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractivePaymentPause() {}

    /**
     * Fixed value: "paymentPause".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatRecordsListByAnchorResListItemAiValueItemInteractivePaymentPauseParams params() {
      return params;
    }

    /**
     * 服务端签发的不透明交互 ID
     */
    @JsonProperty("interruptId")
    public String interruptId() {
      return interruptId;
    }

    /**
     * 卡片展示状态
     * Allowed values: "pending", "submitted", "expired".
     */
    @JsonProperty("status")
    public String status() {
      return status;
    }

    /**
     * 产生该交互的来源节点名称
     */
    @JsonProperty("nodeName")
    public String nodeName() {
      return nodeName;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveAgentAskParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveAgentAskParams() {}

    /**
     * 模型返回的原始 tool call ID
     */
    @JsonProperty("toolCallId")
    public String toolCallId() {
      return toolCallId;
    }

    /**
     * 模型原始工具参数 JSON 字符串，保存及恢复时不重新序列化
     */
    @JsonProperty("arguments")
    public String arguments() {
      return arguments;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInteractive AgentAsk variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveAgentAsk {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveAgentAskParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveAgentAsk() {}

    /**
     * Fixed value: "agentAsk".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatRecordsListByAnchorResListItemAiValueItemInteractiveAgentAskParams params() {
      return params;
    }

    /**
     * 服务端签发的不透明交互 ID
     */
    @JsonProperty("interruptId")
    public String interruptId() {
      return interruptId;
    }

    /**
     * 卡片展示状态
     * Allowed values: "pending", "submitted", "expired".
     */
    @JsonProperty("status")
    public String status() {
      return status;
    }

    /**
     * 产生该交互的来源节点名称
     */
    @JsonProperty("nodeName")
    public String nodeName() {
      return nodeName;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveWorkflowBuilderPreviewParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveWorkflowBuilderPreviewParams() {}

    /**
     * 模型返回的原始 tool call ID
     */
    @JsonProperty("toolCallId")
    public String toolCallId() {
      return toolCallId;
    }

    /**
     * 模型原始 Preview 工具参数 JSON 字符串，展示时解析，恢复时原样使用
     */
    @JsonProperty("arguments")
    public String arguments() {
      return arguments;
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
   * ChatRecordsListByAnchorResListItemAiValueItemInteractive WorkflowBuilderPreview variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractiveWorkflowBuilderPreview {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveWorkflowBuilderPreviewParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemInteractiveWorkflowBuilderPreview() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatRecordsListByAnchorResListItemAiValueItemInteractiveWorkflowBuilderPreviewParams params() {
      return params;
    }

    /**
     * 服务端签发的不透明交互 ID
     */
    @JsonProperty("interruptId")
    public String interruptId() {
      return interruptId;
    }

    /**
     * 卡片展示状态
     * Allowed values: "pending", "submitted", "expired".
     */
    @JsonProperty("status")
    public String status() {
      return status;
    }

    /**
     * 产生该交互的来源节点名称
     */
    @JsonProperty("nodeName")
    public String nodeName() {
      return nodeName;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemInteractive {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemInteractive(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemInteractive fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemInteractive(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isUserSelect() {
      return rawJson != null && rawJson.isObject() && "userSelect".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelect> asUserSelect() {
      if (!isUserSelect()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserSelect.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isUserInput() {
      return rawJson != null && rawJson.isObject() && "userInput".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInput> asUserInput() {
      if (!isUserInput()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInteractiveUserInput.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isPaymentPause() {
      return rawJson != null && rawJson.isObject() && "paymentPause".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInteractivePaymentPause> asPaymentPause() {
      if (!isPaymentPause()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInteractivePaymentPause.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isAgentAsk() {
      return rawJson != null && rawJson.isObject() && "agentAsk".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInteractiveAgentAsk> asAgentAsk() {
      if (!isAgentAsk()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInteractiveAgentAsk.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreview() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemInteractiveWorkflowBuilderPreview> asWorkflowBuilderPreview() {
      if (!isWorkflowBuilderPreview()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemInteractiveWorkflowBuilderPreview.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemPlanStepsItem {
    @JsonProperty("id")
    private String id;

    @JsonProperty("name")
    private String name;

    @JsonProperty("description")
    private String description;

    @JsonProperty("status")
    private String status;

    @JsonProperty("note")
    private String note;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemPlanStepsItem() {}

    /**
     * 步骤 ID，用于在计划更新和前端渲染中稳定定位该步骤
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 步骤名称，简短描述该步骤要完成的事情
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 步骤说明，描述执行该步骤时需要关注的目标和边界
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 步骤状态：pending 待执行，in_progress 执行中，done 已完成，blocked 受阻，skipped 已跳过；未知跨版本状态回退为 unknown
     * Allowed values: "pending", "in_progress", "done", "blocked", "skipped", "unknown".
     */
    @JsonProperty("status")
    public String status() {
      return status;
    }

    /**
     * 步骤备注，记录完成结果、阻塞原因、跳过原因或当前进展
     */
    @JsonProperty("note")
    public String note() {
      return note;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemPlan {
    @JsonProperty("planId")
    private String planId;

    @JsonProperty("name")
    private String name;

    @JsonProperty("description")
    private String description;

    @JsonProperty("steps")
    private List<ChatRecordsListByAnchorResListItemAiValueItemPlanStepsItem> steps;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemPlan() {}

    @JsonProperty("planId")
    public String planId() {
      return planId;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 计划步骤列表，至少包含一个可执行或可验证的步骤
     */
    @JsonProperty("steps")
    public List<ChatRecordsListByAnchorResListItemAiValueItemPlanStepsItem> steps() {
      return steps;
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
   * 已弃用：旧版流式计划状态占位，当前仅通过 plan 事件下发完整计划
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemPlanStatus {
    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemPlanStatus() {}

    /**
     * 计划状态：generating 生成计划中，updating 更新计划中
     * Allowed values: "generating", "updating", "unknown".
     */
    @JsonProperty("status")
    public String status() {
      return status;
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
   * Agent loop 内部 update_plan 调用记录，用于恢复模型上下文和后续 UI 展示
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemAgentPlanUpdate {
    @JsonProperty("id")
    private String id;

    @JsonProperty("functionName")
    private String functionName;

    @JsonProperty("params")
    private String params;

    @JsonProperty("response")
    private String response;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemAgentPlanUpdate() {}

    /**
     * update_plan 工具调用 ID
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 计划更新工具函数名
     */
    @JsonProperty("functionName")
    public String functionName() {
      return functionName;
    }

    /**
     * update_plan 工具参数 JSON 字符串
     */
    @JsonProperty("params")
    public String params() {
      return params;
    }

    /**
     * update_plan 工具返回给模型的结果
     */
    @JsonProperty("response")
    public String response() {
      return response;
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
   * Agent loop 内部 ask_agent 调用记录，用于恢复用户追问上下文和后续 UI 展示
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemAgentAsk {
    @JsonProperty("id")
    private String id;

    @JsonProperty("functionName")
    private String functionName;

    @JsonProperty("params")
    private String params;

    @JsonProperty("askId")
    private String askId;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemAgentAsk() {}

    /**
     * ask_agent 工具调用 ID
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 用户追问工具函数名
     */
    @JsonProperty("functionName")
    public String functionName() {
      return functionName;
    }

    /**
     * ask_agent 工具参数 JSON 字符串
     */
    @JsonProperty("params")
    public String params() {
      return params;
    }

    /**
     * 该追问 ID，用于匹配用户回答
     */
    @JsonProperty("askId")
    public String askId() {
      return askId;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContentPartsItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("text")
    private String text;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContentPartsItem() {}

    /**
     * Fixed value: "text".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("text")
    public String text() {
      return text;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContent {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContent(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContent fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContent(rawJson);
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

    public boolean isParts() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContentPartsItem>> asParts() {
      if (!isParts()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContentPartsItem>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContentPartsItem> parts() {
      return asParts().orElse(null);
    }
  }

  /**
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem System variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystem {
    @JsonProperty("role")
    private String role;

    @JsonProperty("content")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContent content;

    @JsonProperty("name")
    private String name;

    @JsonProperty("reasoning_content")
    private String reasoningContent;

    @JsonProperty("dataId")
    private String dataId;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystem() {}

    /**
     * Fixed value: "system".
     */
    @JsonProperty("role")
    public String role() {
      return role;
    }

    @JsonProperty("content")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystemContent content() {
      return content;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("reasoning_content")
    public String reasoningContent() {
      return reasoningContent;
    }

    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContentPartsItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("text")
    private String text;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContentPartsItem() {}

    /**
     * Fixed value: "text".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("text")
    public String text() {
      return text;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContent {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContent(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContent fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContent(rawJson);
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

    public boolean isParts() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContentPartsItem>> asParts() {
      if (!isParts()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContentPartsItem>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContentPartsItem> parts() {
      return asParts().orElse(null);
    }
  }

  /**
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem Developer variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloper {
    @JsonProperty("role")
    private String role;

    @JsonProperty("content")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContent content;

    @JsonProperty("name")
    private String name;

    @JsonProperty("reasoning_content")
    private String reasoningContent;

    @JsonProperty("dataId")
    private String dataId;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloper() {}

    /**
     * Fixed value: "developer".
     */
    @JsonProperty("role")
    public String role() {
      return role;
    }

    @JsonProperty("content")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloperContent content() {
      return content;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("reasoning_content")
    public String reasoningContent() {
      return reasoningContent;
    }

    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectAgentAskQuestionsItem {
    @JsonProperty("question")
    private String question;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectAgentAskQuestionsItem() {}

    /**
     * 提问时的问题快照
     */
    @JsonProperty("question")
    public String question() {
      return question;
    }

    /**
     * 用户回答内容：选项文本或自定义回答；空字符串表示跳过
     */
    @JsonProperty("value")
    public String value() {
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

  /**
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect AgentAsk variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectAgentAsk {
    @JsonProperty("type")
    private String type;

    @JsonProperty("questions")
    private List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectAgentAskQuestionsItem> questions;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectAgentAsk() {}

    /**
     * 问答输入类型
     * Fixed value: "agentAsk".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 按题目顺序保存的用户回答
     */
    @JsonProperty("questions")
    public List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectAgentAskQuestionsItem> questions() {
      return questions;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect WorkflowBuilderPreviewConfirm variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewConfirm {
    @JsonProperty("type")
    private String type;

    @JsonProperty("action")
    private String action;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewConfirm() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 确认方案并开始搭建
     * Fixed value: "confirm".
     */
    @JsonProperty("action")
    public String action() {
      return action;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect WorkflowBuilderPreviewCancel variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewCancel {
    @JsonProperty("type")
    private String type;

    @JsonProperty("action")
    private String action;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewCancel() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 取消本次搭建
     * Fixed value: "cancel".
     */
    @JsonProperty("action")
    public String action() {
      return action;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect WorkflowBuilderPreviewRevise variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewRevise {
    @JsonProperty("type")
    private String type;

    @JsonProperty("action")
    private String action;

    @JsonProperty("reviseText")
    private String reviseText;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewRevise() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 修改方案
     * Fixed value: "revise".
     */
    @JsonProperty("action")
    public String action() {
      return action;
    }

    /**
     * 修改方案的具体意见，不能为空
     */
    @JsonProperty("reviseText")
    public String reviseText() {
      return reviseText;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isAgentAsk() {
      return rawJson != null && rawJson.isObject() && "agentAsk".equals(rawJson.path("type").asText("")) && !("confirm".equals(rawJson.path("action").asText(""))) && !("cancel".equals(rawJson.path("action").asText(""))) && !("revise".equals(rawJson.path("action").asText(""))) && rawJson.has("questions");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectAgentAsk> asAgentAsk() {
      if (!isAgentAsk()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectAgentAsk.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreviewConfirm() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText("")) && "confirm".equals(rawJson.path("action").asText("")) && rawJson.has("action");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewConfirm> asWorkflowBuilderPreviewConfirm() {
      if (!isWorkflowBuilderPreviewConfirm()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewConfirm.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreviewCancel() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText("")) && "cancel".equals(rawJson.path("action").asText("")) && rawJson.has("action");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewCancel> asWorkflowBuilderPreviewCancel() {
      if (!isWorkflowBuilderPreviewCancel()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewCancel.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreviewRevise() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText("")) && "revise".equals(rawJson.path("action").asText("")) && rawJson.has("action") && rawJson.has("reviseText");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewRevise> asWorkflowBuilderPreviewRevise() {
      if (!isWorkflowBuilderPreviewRevise()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelectWorkflowBuilderPreviewRevise.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem Select variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelect {
    @JsonProperty("type")
    private String type;

    @JsonProperty("select")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect select;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelect() {}

    /**
     * Fixed value: "select".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("select")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelectSelect select() {
      return select;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem Text variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemText {
    @JsonProperty("type")
    private String type;

    @JsonProperty("text")
    private String text;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemText() {}

    /**
     * Fixed value: "text".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("text")
    public String text() {
      return text;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemImageUrlImageUrl {
    @JsonProperty("url")
    private String url;

    @JsonProperty("detail")
    private String detail;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemImageUrlImageUrl() {}

    @JsonProperty("url")
    public String url() {
      return url;
    }

    /**
     * Allowed values: "auto", "low", "high".
     */
    @JsonProperty("detail")
    public String detail() {
      return detail;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem ImageUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemImageUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("image_url")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemImageUrlImageUrl imageUrl;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemImageUrl() {}

    /**
     * Fixed value: "image_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("image_url")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemImageUrlImageUrl imageUrl() {
      return imageUrl;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemInputAudioInputAudio {
    @JsonProperty("data")
    private String data;

    @JsonProperty("format")
    private String format;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemInputAudioInputAudio() {}

    @JsonProperty("data")
    public String data() {
      return data;
    }

    /**
     * 已知音频格式；未知时省略，由模型接口处理音频内容
     * Allowed values: "mp3", "wav", "ogg", "m4a", "amr", "mpga".
     */
    @JsonProperty("format")
    public String format() {
      return format;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem InputAudio variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemInputAudio {
    @JsonProperty("type")
    private String type;

    @JsonProperty("input_audio")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemInputAudioInputAudio inputAudio;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemInputAudio() {}

    /**
     * Fixed value: "input_audio".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("input_audio")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemInputAudioInputAudio inputAudio() {
      return inputAudio;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemVideoUrlVideoUrl {
    @JsonProperty("url")
    private String url;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemVideoUrlVideoUrl() {}

    @JsonProperty("url")
    public String url() {
      return url;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem VideoUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemVideoUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("video_url")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemVideoUrlVideoUrl videoUrl;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemVideoUrl() {}

    /**
     * Fixed value: "video_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("video_url")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemVideoUrlVideoUrl videoUrl() {
      return videoUrl;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFileFile {
    @JsonProperty("file_data")
    private String fileData;

    @JsonProperty("file_id")
    private String fileId;

    @JsonProperty("filename")
    private String filename;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFileFile() {}

    @JsonProperty("file_data")
    public String fileData() {
      return fileData;
    }

    @JsonProperty("file_id")
    public String fileId() {
      return fileId;
    }

    @JsonProperty("filename")
    public String filename() {
      return filename;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem File variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFile {
    @JsonProperty("type")
    private String type;

    @JsonProperty("file")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFileFile file;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFile() {}

    /**
     * Fixed value: "file".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("file")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFileFile file() {
      return file;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem FileUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFileUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("name")
    private String name;

    @JsonProperty("url")
    private String url;

    @JsonProperty("fileType")
    private String fileType;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFileUrl() {}

    /**
     * Fixed value: "file_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("url")
    public String url() {
      return url;
    }

    /**
     * Allowed values: "audio", "video", "document", "unknown", "file".
     */
    @JsonProperty("fileType")
    public String fileType() {
      return fileType;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isSelect() {
      return rawJson != null && rawJson.isObject() && "select".equals(rawJson.path("type").asText("")) && rawJson.has("select");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelect> asSelect() {
      if (!isSelect()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemSelect.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isText() {
      return rawJson != null && rawJson.isObject() && "text".equals(rawJson.path("type").asText("")) && rawJson.has("text");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemText> asText() {
      if (!isText()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemText.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isImageUrl() {
      return rawJson != null && rawJson.isObject() && "image_url".equals(rawJson.path("type").asText("")) && rawJson.has("image_url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemImageUrl> asImageUrl() {
      if (!isImageUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemImageUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isInputAudio() {
      return rawJson != null && rawJson.isObject() && "input_audio".equals(rawJson.path("type").asText("")) && rawJson.has("input_audio");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemInputAudio> asInputAudio() {
      if (!isInputAudio()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemInputAudio.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVideoUrl() {
      return rawJson != null && rawJson.isObject() && "video_url".equals(rawJson.path("type").asText("")) && rawJson.has("video_url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemVideoUrl> asVideoUrl() {
      if (!isVideoUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemVideoUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isFile() {
      return rawJson != null && rawJson.isObject() && "file".equals(rawJson.path("type").asText("")) && rawJson.has("file");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFile> asFile() {
      if (!isFile()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFile.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isFileUrl() {
      return rawJson != null && rawJson.isObject() && "file_url".equals(rawJson.path("type").asText("")) && rawJson.has("url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFileUrl> asFileUrl() {
      if (!isFileUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItemFileUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContent {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContent(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContent fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContent(rawJson);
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

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContentListItem> list() {
      return asList().orElse(null);
    }
  }

  /**
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem User variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUser {
    @JsonProperty("role")
    private String role;

    @JsonProperty("content")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContent content;

    @JsonProperty("name")
    private String name;

    @JsonProperty("reasoning_content")
    private String reasoningContent;

    @JsonProperty("dataId")
    private String dataId;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUser() {}

    /**
     * Fixed value: "user".
     */
    @JsonProperty("role")
    public String role() {
      return role;
    }

    @JsonProperty("content")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUserContent content() {
      return content;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("reasoning_content")
    public String reasoningContent() {
      return reasoningContent;
    }

    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItem Text variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItemText {
    @JsonProperty("type")
    private String type;

    @JsonProperty("text")
    private String text;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItemText() {}

    /**
     * Fixed value: "text".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("text")
    public String text() {
      return text;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItem Refusal variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItemRefusal {
    @JsonProperty("type")
    private String type;

    @JsonProperty("refusal")
    private String refusal;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItemRefusal() {}

    /**
     * Fixed value: "refusal".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("refusal")
    public String refusal() {
      return refusal;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isText() {
      return rawJson != null && rawJson.isObject() && "text".equals(rawJson.path("type").asText("")) && rawJson.has("text");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItemText> asText() {
      if (!isText()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItemText.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isRefusal() {
      return rawJson != null && rawJson.isObject() && "refusal".equals(rawJson.path("type").asText("")) && rawJson.has("refusal");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItemRefusal> asRefusal() {
      if (!isRefusal()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItemRefusal.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * Assistant message content
   */
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContent {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContent(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContent fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContent(rawJson);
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

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItem>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItem>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContentListItem> list() {
      return asList().orElse(null);
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantToolCallsItemFunction {
    @JsonProperty("arguments")
    private String arguments;

    @JsonProperty("name")
    private String name;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantToolCallsItemFunction() {}

    /**
     * 工具参数
     */
    @JsonProperty("arguments")
    public String arguments() {
      return arguments;
    }

    /**
     * 工具名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantToolCallsItem {
    @JsonProperty("id")
    private String id;

    @JsonProperty("type")
    private String type;

    @JsonProperty("function")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantToolCallsItemFunction function;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantToolCallsItem() {}

    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * Fixed value: "function".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("function")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantToolCallsItemFunction function() {
      return function;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantAudio {
    @JsonProperty("id")
    private String id;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantAudio() {}

    @JsonProperty("id")
    public String id() {
      return id;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantFunctionCall {
    @JsonProperty("arguments")
    private String arguments;

    @JsonProperty("name")
    private String name;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantFunctionCall() {}

    /**
     * 工具参数
     */
    @JsonProperty("arguments")
    public String arguments() {
      return arguments;
    }

    /**
     * 工具名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem Assistant variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistant {
    @JsonProperty("role")
    private String role;

    @JsonProperty("content")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContent content;

    @JsonProperty("tool_calls")
    private List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantToolCallsItem> toolCalls;

    @Deprecated
    @JsonProperty("interactive")
    private Map<String, Object> interactive;

    @JsonProperty("audio")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantAudio audio;

    @Deprecated
    @JsonProperty("function_call")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantFunctionCall functionCall;

    @JsonProperty("name")
    private String name;

    @JsonProperty("refusal")
    private String refusal;

    @JsonProperty("reasoning_content")
    private String reasoningContent;

    @JsonProperty("dataId")
    private String dataId;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistant() {}

    /**
     * Fixed value: "assistant".
     */
    @JsonProperty("role")
    public String role() {
      return role;
    }

    /**
     * Assistant message content
     */
    @JsonProperty("content")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantContent content() {
      return content;
    }

    /**
     * 工具调用
     */
    @JsonProperty("tool_calls")
    public List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantToolCallsItem> toolCalls() {
      return toolCalls;
    }

    /**
     * 已弃用：客户端入站交互载荷不再用于恢复工作流断点，服务端会统一忽略该字段
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("interactive")
    public Map<String, Object> interactive() {
      return interactive;
    }

    @JsonProperty("audio")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantAudio audio() {
      return audio;
    }

    /**
     * 函数调用
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("function_call")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistantFunctionCall functionCall() {
      return functionCall;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("refusal")
    public String refusal() {
      return refusal;
    }

    @JsonProperty("reasoning_content")
    public String reasoningContent() {
      return reasoningContent;
    }

    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItem Text variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemText {
    @JsonProperty("type")
    private String type;

    @JsonProperty("text")
    private String text;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemText() {}

    /**
     * Fixed value: "text".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("text")
    public String text() {
      return text;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemImageUrlImageUrl {
    @JsonProperty("url")
    private String url;

    @JsonProperty("detail")
    private String detail;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemImageUrlImageUrl() {}

    @JsonProperty("url")
    public String url() {
      return url;
    }

    /**
     * Allowed values: "auto", "low", "high".
     */
    @JsonProperty("detail")
    public String detail() {
      return detail;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItem ImageUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemImageUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("image_url")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemImageUrlImageUrl imageUrl;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemImageUrl() {}

    /**
     * Fixed value: "image_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("image_url")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemImageUrlImageUrl imageUrl() {
      return imageUrl;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isText() {
      return rawJson != null && rawJson.isObject() && "text".equals(rawJson.path("type").asText("")) && rawJson.has("text");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemText> asText() {
      if (!isText()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemText.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isImageUrl() {
      return rawJson != null && rawJson.isObject() && "image_url".equals(rawJson.path("type").asText("")) && rawJson.has("image_url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemImageUrl> asImageUrl() {
      if (!isImageUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItemImageUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContent {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContent(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContent fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContent(rawJson);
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

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItem>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItem>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContentListItem> list() {
      return asList().orElse(null);
    }
  }

  /**
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem Tool variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemTool {
    @JsonProperty("role")
    private String role;

    @JsonProperty("content")
    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContent content;

    @JsonProperty("tool_call_id")
    private String toolCallId;

    @JsonProperty("name")
    private String name;

    @JsonProperty("reasoning_content")
    private String reasoningContent;

    @JsonProperty("dataId")
    private String dataId;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemTool() {}

    /**
     * Fixed value: "tool".
     */
    @JsonProperty("role")
    public String role() {
      return role;
    }

    @JsonProperty("content")
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemToolContent content() {
      return content;
    }

    @JsonProperty("tool_call_id")
    public String toolCallId() {
      return toolCallId;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("reasoning_content")
    public String reasoningContent() {
      return reasoningContent;
    }

    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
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
   * ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem Function variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemFunction {
    @JsonProperty("role")
    private String role;

    @JsonProperty("content")
    private String content;

    @JsonProperty("name")
    private String name;

    @JsonProperty("reasoning_content")
    private String reasoningContent;

    @JsonProperty("dataId")
    private String dataId;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemFunction() {}

    /**
     * Fixed value: "function".
     */
    @JsonProperty("role")
    public String role() {
      return role;
    }

    @JsonProperty("content")
    public String content() {
      return content;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("reasoning_content")
    public String reasoningContent() {
      return reasoningContent;
    }

    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isSystem() {
      return rawJson != null && rawJson.isObject() && "system".equals(rawJson.path("role").asText("")) && rawJson.has("content");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystem> asSystem() {
      if (!isSystem()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemSystem.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isDeveloper() {
      return rawJson != null && rawJson.isObject() && "developer".equals(rawJson.path("role").asText("")) && rawJson.has("content");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloper> asDeveloper() {
      if (!isDeveloper()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemDeveloper.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isUser() {
      return rawJson != null && rawJson.isObject() && "user".equals(rawJson.path("role").asText("")) && rawJson.has("content");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUser> asUser() {
      if (!isUser()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemUser.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isAssistant() {
      return rawJson != null && rawJson.isObject() && "assistant".equals(rawJson.path("role").asText(""));
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistant> asAssistant() {
      if (!isAssistant()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemAssistant.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isTool() {
      return rawJson != null && rawJson.isObject() && "tool".equals(rawJson.path("role").asText("")) && rawJson.has("content") && rawJson.has("tool_call_id");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemTool> asTool() {
      if (!isTool()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemTool.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isFunction() {
      return rawJson != null && rawJson.isObject() && "function".equals(rawJson.path("role").asText("")) && rawJson.has("content") && rawJson.has("name");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemFunction> asFunction() {
      if (!isFunction()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItemFunction.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemWorkflowBuilderVersion {
    @JsonProperty("versionNo")
    private Long versionNo;

    @JsonProperty("name")
    private String name;

    @JsonProperty("filename")
    private String filename;

    @JsonProperty("checksum")
    private String checksum;

    @JsonProperty("generatedAt")
    private String generatedAt;

    @JsonProperty("s3Key")
    private String s3Key;

    @JsonProperty("expiresAt")
    private String expiresAt;

    @JsonProperty("appliedAt")
    private String appliedAt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemWorkflowBuilderVersion() {}

    /**
     * 当前工作流辅助生成会话中的 AI 生成版本序号
     */
    @JsonProperty("versionNo")
    public Long versionNo() {
      return versionNo;
    }

    /**
     * 版本展示名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 版本 JSON 文件名
     */
    @JsonProperty("filename")
    public String filename() {
      return filename;
    }

    /**
     * WorkflowDocument 的 SHA-256 checksum
     */
    @JsonProperty("checksum")
    public String checksum() {
      return checksum;
    }

    /**
     * AI 完成生成的时间
     */
    @JsonProperty("generatedAt")
    public String generatedAt() {
      return generatedAt;
    }

    /**
     * 生成校验成功后归档到聊天文件 S3 的对象 key
     */
    @JsonProperty("s3Key")
    public String s3Key() {
      return s3Key;
    }

    /**
     * S3 版本过期时间
     */
    @JsonProperty("expiresAt")
    public String expiresAt() {
      return expiresAt;
    }

    /**
     * 版本首次成功应用到画布的时间
     */
    @JsonProperty("appliedAt")
    public String appliedAt() {
      return appliedAt;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemChatAgentBuilderVersion {
    @JsonProperty("s3Key")
    private String s3Key;

    @JsonProperty("expiresAt")
    private String expiresAt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemChatAgentBuilderVersion() {}

    /**
     * 生成配置的 S3 归档 key
     */
    @JsonProperty("s3Key")
    public String s3Key() {
      return s3Key;
    }

    /**
     * 生成配置的过期时间
     */
    @JsonProperty("expiresAt")
    public String expiresAt() {
      return expiresAt;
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
   * ChatRecordsListByAnchorResListItemAiValueItemToolContentItem Text variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolContentItemText {
    @JsonProperty("type")
    private String type;

    @JsonProperty("text")
    private String text;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolContentItemText() {}

    /**
     * Fixed value: "text".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("text")
    public String text() {
      return text;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolContentItemImageUrlImageUrl {
    @JsonProperty("url")
    private String url;

    @JsonProperty("detail")
    private String detail;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolContentItemImageUrlImageUrl() {}

    @JsonProperty("url")
    public String url() {
      return url;
    }

    /**
     * Allowed values: "auto", "low", "high".
     */
    @JsonProperty("detail")
    public String detail() {
      return detail;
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
   * ChatRecordsListByAnchorResListItemAiValueItemToolContentItem ImageUrl variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolContentItemImageUrl {
    @JsonProperty("type")
    private String type;

    @JsonProperty("image_url")
    private ChatRecordsListByAnchorResListItemAiValueItemToolContentItemImageUrlImageUrl imageUrl;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolContentItemImageUrl() {}

    /**
     * Fixed value: "image_url".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("image_url")
    public ChatRecordsListByAnchorResListItemAiValueItemToolContentItemImageUrlImageUrl imageUrl() {
      return imageUrl;
    }

    @JsonProperty("key")
    public String key() {
      return key;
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

  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolContentItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiValueItemToolContentItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiValueItemToolContentItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiValueItemToolContentItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isText() {
      return rawJson != null && rawJson.isObject() && "text".equals(rawJson.path("type").asText("")) && rawJson.has("text");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemToolContentItemText> asText() {
      if (!isText()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemToolContentItemText.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isImageUrl() {
      return rawJson != null && rawJson.isObject() && "image_url".equals(rawJson.path("type").asText("")) && rawJson.has("image_url");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiValueItemToolContentItemImageUrl> asImageUrl() {
      if (!isImageUrl()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiValueItemToolContentItemImageUrl.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 子 Agent 工具执行引用指针，用于按轮懒加载执行过程与跨轮续跑
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiValueItemToolSubAgentRef {
    @JsonProperty("subSessionId")
    private Object subSessionId;

    @JsonProperty("runSeq")
    private Long runSeq;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemToolSubAgentRef() {}

    /**
     * 子 Agent 会话 ID（同时作为 resumeAgentId 续跑凭证）
     */
    @JsonProperty("subSessionId")
    public Object subSessionId() {
      return subSessionId;
    }

    /**
     * 本次工具调用对应的子 Agent 单调运行轮次号
     */
    @JsonProperty("runSeq")
    public Long runSeq() {
      return runSeq;
    }

    /**
     * 本次子 Agent 调用的运行状态
     * Allowed values: "completed", "failed", "stopped", "unknown".
     */
    @JsonProperty("status")
    public String status() {
      return status;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItemTool {
    @JsonProperty("id")
    private String id;

    @JsonProperty("toolName")
    private String toolName;

    @JsonProperty("toolAvatar")
    private String toolAvatar;

    @JsonProperty("params")
    private String params;

    @JsonProperty("response")
    private String response;

    @JsonProperty("content")
    private List<ChatRecordsListByAnchorResListItemAiValueItemToolContentItem> content;

    @JsonProperty("subAgentRef")
    private ChatRecordsListByAnchorResListItemAiValueItemToolSubAgentRef subAgentRef;

    @JsonProperty("hideDetails")
    private Boolean hideDetails;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    @JsonProperty("internalOnly")
    private Boolean internalOnly;

    @JsonProperty("functionName")
    private String functionName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItemTool() {}

    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("toolName")
    public String toolName() {
      return toolName;
    }

    @JsonProperty("toolAvatar")
    public String toolAvatar() {
      return toolAvatar;
    }

    @JsonProperty("params")
    public String params() {
      return params;
    }

    @JsonProperty("response")
    public String response() {
      return response;
    }

    /**
     * 工具实际返回给模型的结构化内容
     */
    @JsonProperty("content")
    public List<ChatRecordsListByAnchorResListItemAiValueItemToolContentItem> content() {
      return content;
    }

    /**
     * 子 Agent 工具执行引用指针，用于按轮懒加载执行过程与跨轮续跑
     */
    @JsonProperty("subAgentRef")
    public ChatRecordsListByAnchorResListItemAiValueItemToolSubAgentRef subAgentRef() {
      return subAgentRef;
    }

    /**
     * 仅展示工具信息，不提供参数或响应详情
     */
    @JsonProperty("hideDetails")
    public Boolean hideDetails() {
      return hideDetails;
    }

    /**
     * 隐藏内部工具展示，仍保留模型上下文
     */
    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
    }

    /**
     * 内部目录工具上下文，仅供服务端恢复，对外移除详情
     */
    @JsonProperty("internalOnly")
    public Boolean internalOnly() {
      return internalOnly;
    }

    @JsonProperty("functionName")
    public String functionName() {
      return functionName;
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
  public static final class ChatRecordsListByAnchorResListItemAiValueItem {
    @JsonProperty("userMessage")
    private ChatRecordsListByAnchorResListItemAiValueItemUserMessage userMessage;

    @JsonProperty("inputContext")
    private ChatRecordsListByAnchorResListItemAiValueItemInputContext inputContext;

    @JsonProperty("id")
    private String id;

    @JsonProperty("modelResponseId")
    private String modelResponseId;

    @JsonProperty("toolCallIds")
    private List<String> toolCallIds;

    @JsonProperty("displayOnly")
    private Boolean displayOnly;

    @JsonProperty("toolResponses")
    private List<ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItem> toolResponses;

    @Deprecated
    @JsonProperty("askId")
    private String askId;

    @JsonProperty("text")
    private ChatRecordsListByAnchorResListItemAiValueItemText text;

    @JsonProperty("reasoning")
    private ChatRecordsListByAnchorResListItemAiValueItemReasoning reasoning;

    @JsonProperty("tools")
    private List<ChatRecordsListByAnchorResListItemAiValueItemToolsItem> tools;

    @JsonProperty("skills")
    private List<ChatRecordsListByAnchorResListItemAiValueItemSkillsItem> skills;

    @JsonProperty("interactive")
    private ChatRecordsListByAnchorResListItemAiValueItemInteractive interactive;

    @JsonProperty("plan")
    private ChatRecordsListByAnchorResListItemAiValueItemPlan plan;

    @Deprecated
    @JsonProperty("planStatus")
    private ChatRecordsListByAnchorResListItemAiValueItemPlanStatus planStatus;

    @JsonProperty("agentPlanUpdate")
    private ChatRecordsListByAnchorResListItemAiValueItemAgentPlanUpdate agentPlanUpdate;

    @Deprecated
    @JsonProperty("agentAsk")
    private ChatRecordsListByAnchorResListItemAiValueItemAgentAsk agentAsk;

    @JsonProperty("contextCheckpoint")
    private String contextCheckpoint;

    @JsonProperty("contextCheckpointTail")
    private List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem> contextCheckpointTail;

    @JsonProperty("contextPrunedToolCalls")
    private Map<String, String> contextPrunedToolCalls;

    @JsonProperty("workflowBuilderVersion")
    private ChatRecordsListByAnchorResListItemAiValueItemWorkflowBuilderVersion workflowBuilderVersion;

    @JsonProperty("chatAgentBuilderVersion")
    private ChatRecordsListByAnchorResListItemAiValueItemChatAgentBuilderVersion chatAgentBuilderVersion;

    @Deprecated
    @JsonProperty("tool")
    private ChatRecordsListByAnchorResListItemAiValueItemTool tool;

    @JsonProperty("hideReason")
    private Boolean hideReason;

    @JsonProperty("hideInUI")
    private Boolean hideInUi;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiValueItem() {}

    /**
     * 服务端追加的隐藏 User 指令，按原顺序恢复，不重置历史
     */
    @JsonProperty("userMessage")
    public ChatRecordsListByAnchorResListItemAiValueItemUserMessage userMessage() {
      return userMessage;
    }

    /**
     * 本轮实际消费的 Human 改写输入，保留技能、时间、文件等上下文，不保存历史快照
     */
    @JsonProperty("inputContext")
    public ChatRecordsListByAnchorResListItemAiValueItemInputContext inputContext() {
      return inputContext;
    }

    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 本次模型响应的稳定关联 ID
     */
    @JsonProperty("modelResponseId")
    public String modelResponseId() {
      return modelResponseId;
    }

    /**
     * 本次响应的工具调用原始顺序，含交互工具
     */
    @JsonProperty("toolCallIds")
    public List<String> toolCallIds() {
      return toolCallIds;
    }

    /**
     * 子工具展示输出，不进入父模型上下文
     */
    @JsonProperty("displayOnly")
    public Boolean displayOnly() {
      return displayOnly;
    }

    /**
     * 子工具续跑产生的实际结果，补齐原调用，不创建新调用
     */
    @JsonProperty("toolResponses")
    public List<ChatRecordsListByAnchorResListItemAiValueItemToolResponsesItem> toolResponses() {
      return toolResponses;
    }

    /**
     * 旧版 Ask 关联字段，新消息停止写入
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("askId")
    public String askId() {
      return askId;
    }

    @JsonProperty("text")
    public ChatRecordsListByAnchorResListItemAiValueItemText text() {
      return text;
    }

    @JsonProperty("reasoning")
    public ChatRecordsListByAnchorResListItemAiValueItemReasoning reasoning() {
      return reasoning;
    }

    @JsonProperty("tools")
    public List<ChatRecordsListByAnchorResListItemAiValueItemToolsItem> tools() {
      return tools;
    }

    @JsonProperty("skills")
    public List<ChatRecordsListByAnchorResListItemAiValueItemSkillsItem> skills() {
      return skills;
    }

    @JsonProperty("interactive")
    public ChatRecordsListByAnchorResListItemAiValueItemInteractive interactive() {
      return interactive;
    }

    @JsonProperty("plan")
    public ChatRecordsListByAnchorResListItemAiValueItemPlan plan() {
      return plan;
    }

    /**
     * 已弃用：旧版流式计划状态占位，当前仅通过 plan 事件下发完整计划
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("planStatus")
    public ChatRecordsListByAnchorResListItemAiValueItemPlanStatus planStatus() {
      return planStatus;
    }

    @JsonProperty("agentPlanUpdate")
    public ChatRecordsListByAnchorResListItemAiValueItemAgentPlanUpdate agentPlanUpdate() {
      return agentPlanUpdate;
    }

    /**
     * 旧版 Ask 副本，新消息仅保存 interactive
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("agentAsk")
    public ChatRecordsListByAnchorResListItemAiValueItemAgentAsk agentAsk() {
      return agentAsk;
    }

    @JsonProperty("contextCheckpoint")
    public String contextCheckpoint() {
      return contextCheckpoint;
    }

    /**
     * 压缩检查点后保留的原始热尾消息（仅内部上下文恢复使用，对外接口剥离）
     */
    @JsonProperty("contextCheckpointTail")
    public List<ChatRecordsListByAnchorResListItemAiValueItemContextCheckpointTailItem> contextCheckpointTail() {
      return contextCheckpointTail;
    }

    /**
     * L2 上下文裁剪记录的 toolCallId 到占位文本映射（仅内部上下文恢复使用，对外接口剥离）
     */
    @JsonProperty("contextPrunedToolCalls")
    public Map<String, String> contextPrunedToolCalls() {
      return contextPrunedToolCalls;
    }

    @JsonProperty("workflowBuilderVersion")
    public ChatRecordsListByAnchorResListItemAiValueItemWorkflowBuilderVersion workflowBuilderVersion() {
      return workflowBuilderVersion;
    }

    @JsonProperty("chatAgentBuilderVersion")
    public ChatRecordsListByAnchorResListItemAiValueItemChatAgentBuilderVersion chatAgentBuilderVersion() {
      return chatAgentBuilderVersion;
    }

    /**
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("tool")
    public ChatRecordsListByAnchorResListItemAiValueItemTool tool() {
      return tool;
    }

    @JsonProperty("hideReason")
    public Boolean hideReason() {
      return hideReason;
    }

    @JsonProperty("hideInUI")
    public Boolean hideInUi() {
      return hideInUi;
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
  public static final class ChatRecordsListByAnchorResListItemAiAdminFeedback {
    @JsonProperty("feedbackDataId")
    private String feedbackDataId;

    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("collectionId")
    private String collectionId;

    @JsonProperty("q")
    private String q;

    @JsonProperty("a")
    private String a;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiAdminFeedback() {}

    @JsonProperty("feedbackDataId")
    public String feedbackDataId() {
      return feedbackDataId;
    }

    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    @JsonProperty("collectionId")
    public String collectionId() {
      return collectionId;
    }

    @JsonProperty("q")
    public String q() {
      return q;
    }

    @JsonProperty("a")
    public String a() {
      return a;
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
   * 错误信息
   */
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemError {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiResponseDataItemError(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiResponseDataItemError fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiResponseDataItemError(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isObject() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<Map<String, Object>> asObject() {
      if (!isObject()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<Map<String, Object>>() {}.getType()));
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemModerationRecordsItemHitsItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("providerLabel")
    private String providerLabel;

    @JsonProperty("score")
    private Double score;

    @JsonProperty("keywords")
    private List<String> keywords;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemModerationRecordsItemHitsItem() {}

    @JsonProperty("label")
    public String label() {
      return label;
    }

    @JsonProperty("providerLabel")
    public String providerLabel() {
      return providerLabel;
    }

    @JsonProperty("score")
    public Double score() {
      return score;
    }

    @JsonProperty("keywords")
    public List<String> keywords() {
      return keywords;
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemModerationRecordsItem {
    @JsonProperty("stage")
    private String stage;

    @JsonProperty("targetField")
    private String targetField;

    @JsonProperty("verdict")
    private String verdict;

    @JsonProperty("actionTaken")
    private String actionTaken;

    @JsonProperty("hits")
    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemModerationRecordsItemHitsItem> hits;

    @JsonProperty("keywords")
    private List<String> keywords;

    @JsonProperty("content")
    private String content;

    @JsonProperty("errorMessage")
    private String errorMessage;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemModerationRecordsItem() {}

    /**
     * 审核环节：entry(用户输入) | model_input(传入模型) | output(展示给用户)
     * Allowed values: "entry", "model_input", "output", "unknown".
     */
    @JsonProperty("stage")
    public String stage() {
      return stage;
    }

    /**
     * 具体被审字段
     */
    @JsonProperty("targetField")
    public String targetField() {
      return targetField;
    }

    /**
     * 裁决结果
     * Allowed values: "pass", "suspected", "block", "error", "unknown".
     */
    @JsonProperty("verdict")
    public String verdict() {
      return verdict;
    }

    /**
     * 执行动作
     * Allowed values: "pass", "block", "replace", "unknown".
     */
    @JsonProperty("actionTaken")
    public String actionTaken() {
      return actionTaken;
    }

    @JsonProperty("hits")
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemModerationRecordsItemHitsItem> hits() {
      return hits;
    }

    @JsonProperty("keywords")
    public List<String> keywords() {
      return keywords;
    }

    /**
     * 被审文本原文
     */
    @JsonProperty("content")
    public String content() {
      return content;
    }

    @JsonProperty("errorMessage")
    public String errorMessage() {
      return errorMessage;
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ScoreItem() {}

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
   * ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSourceCapabilities capabilities() {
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1 {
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

    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ScoreItem> score;

    private Double legacyScore;

    @JsonProperty("metadata")
    private Map<String, Object> metadata;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("synonymMappings")
    private Map<String, String> synonymMappings;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSource externalSource;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1() {}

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
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1ExternalSource externalSource() {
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

  /**
   * ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSourceCapabilities capabilities() {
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
   * 音视频片段时间轴元数据
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2Metadata {
    @JsonProperty("startSeconds")
    private Double startSeconds;

    @JsonProperty("endSeconds")
    private Double endSeconds;

    @JsonProperty("title")
    private String title;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2Metadata() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ScoreItem() {}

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
   * 搜索数据引用响应项（精简）
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2 {
    @JsonProperty("id")
    private String id;

    @JsonProperty("chunkIndex")
    private Double chunkIndex;

    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("collectionId")
    private String collectionId;

    @JsonProperty("collectionType")
    private String collectionType;

    @JsonProperty("sourceId")
    private String sourceId;

    @JsonProperty("sourceName")
    private String sourceName;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSource externalSource;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("q")
    private String q;

    @JsonProperty("metadata")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2Metadata metadata;

    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ScoreItem> score;

    private Double legacyScore;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2() {}

    /**
     * 数据 ID（原生知识库为 ObjectId，外部知识库为稳定引用 ID）
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 块索引
     */
    @JsonProperty("chunkIndex")
    public Double chunkIndex() {
      return chunkIndex;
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
     * 集合类型
     * Allowed values: "folder", "virtual", "file", "link", "externalFile", "apiFile", "images", "audio", "video".
     */
    @JsonProperty("collectionType")
    public String collectionType() {
      return collectionType;
    }

    /**
     * 来源 ID
     */
    @JsonProperty("sourceId")
    public String sourceId() {
      return sourceId;
    }

    /**
     * 来源名称
     */
    @JsonProperty("sourceName")
    public String sourceName() {
      return sourceName;
    }

    /**
     * 第三方知识库的文档、分块和可用回源能力
     */
    @JsonProperty("externalSource")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ExternalSource externalSource() {
      return externalSource;
    }

    /**
     * 检索排名
     */
    @JsonProperty("retrievalRank")
    public Double retrievalRank() {
      return retrievalRank;
    }

    /**
     * 历史快照或内存调试模式下的分块正文（新写入外部知识库不持久化正文）
     */
    @JsonProperty("q")
    public String q() {
      return q;
    }

    /**
     * 音视频片段时间轴元数据
     */
    @JsonProperty("metadata")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2Metadata metadata() {
      return metadata;
    }

    /**
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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

  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("q");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemHistoryPreviewItem {
    @JsonProperty("obj")
    private String obj;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemHistoryPreviewItem() {}

    /**
     * Allowed values: "System", "Human", "AI", "unknown".
     */
    @JsonProperty("obj")
    public String obj() {
      return obj;
    }

    @JsonProperty("value")
    public String value() {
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ScoreItem() {}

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
   * ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSourceCapabilities capabilities() {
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1 {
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

    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ScoreItem> score;

    private Double legacyScore;

    @JsonProperty("metadata")
    private Map<String, Object> metadata;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("synonymMappings")
    private Map<String, String> synonymMappings;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSource externalSource;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1() {}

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
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1ExternalSource externalSource() {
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

  /**
   * ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSourceCapabilities capabilities() {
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
   * 音视频片段时间轴元数据
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2Metadata {
    @JsonProperty("startSeconds")
    private Double startSeconds;

    @JsonProperty("endSeconds")
    private Double endSeconds;

    @JsonProperty("title")
    private String title;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2Metadata() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ScoreItem() {}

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
   * 搜索数据引用响应项（精简）
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2 {
    @JsonProperty("id")
    private String id;

    @JsonProperty("chunkIndex")
    private Double chunkIndex;

    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("collectionId")
    private String collectionId;

    @JsonProperty("collectionType")
    private String collectionType;

    @JsonProperty("sourceId")
    private String sourceId;

    @JsonProperty("sourceName")
    private String sourceName;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSource externalSource;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("q")
    private String q;

    @JsonProperty("metadata")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2Metadata metadata;

    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ScoreItem> score;

    private Double legacyScore;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2() {}

    /**
     * 数据 ID（原生知识库为 ObjectId，外部知识库为稳定引用 ID）
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 块索引
     */
    @JsonProperty("chunkIndex")
    public Double chunkIndex() {
      return chunkIndex;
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
     * 集合类型
     * Allowed values: "folder", "virtual", "file", "link", "externalFile", "apiFile", "images", "audio", "video".
     */
    @JsonProperty("collectionType")
    public String collectionType() {
      return collectionType;
    }

    /**
     * 来源 ID
     */
    @JsonProperty("sourceId")
    public String sourceId() {
      return sourceId;
    }

    /**
     * 来源名称
     */
    @JsonProperty("sourceName")
    public String sourceName() {
      return sourceName;
    }

    /**
     * 第三方知识库的文档、分块和可用回源能力
     */
    @JsonProperty("externalSource")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ExternalSource externalSource() {
      return externalSource;
    }

    /**
     * 检索排名
     */
    @JsonProperty("retrievalRank")
    public Double retrievalRank() {
      return retrievalRank;
    }

    /**
     * 历史快照或内存调试模式下的分块正文（新写入外部知识库不持久化正文）
     */
    @JsonProperty("q")
    public String q() {
      return q;
    }

    /**
     * 音视频片段时间轴元数据
     */
    @JsonProperty("metadata")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2Metadata metadata() {
      return metadata;
    }

    /**
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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

  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("q");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 分类问题Agent项
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemCqListItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemCqListItem() {}

    /**
     * 分类值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 分类键
     */
    @JsonProperty("key")
    public String key() {
      return key;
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
   * 请求体
   */
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemBody {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiResponseDataItemBody(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiResponseDataItemBody fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiResponseDataItemBody(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isObject() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<Map<String, Object>> asObject() {
      if (!isObject()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<Map<String, Object>>() {}.getType()));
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

  /**
   * 压缩文本Agent
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemCompressTextAgent {
    @JsonProperty("inputTokens")
    private Double inputTokens;

    @JsonProperty("cacheReadTokens")
    private Double cacheReadTokens;

    @JsonProperty("cacheCreationTokens")
    private Double cacheCreationTokens;

    @JsonProperty("outputTokens")
    private Double outputTokens;

    @JsonProperty("totalPoints")
    private Double totalPoints;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemCompressTextAgent() {}

    /**
     * 输入 token
     */
    @JsonProperty("inputTokens")
    public Double inputTokens() {
      return inputTokens;
    }

    /**
     * 输入中缓存读取 token
     */
    @JsonProperty("cacheReadTokens")
    public Double cacheReadTokens() {
      return cacheReadTokens;
    }

    /**
     * 输入中缓存创建 token
     */
    @JsonProperty("cacheCreationTokens")
    public Double cacheCreationTokens() {
      return cacheCreationTokens;
    }

    /**
     * 输出 token
     */
    @JsonProperty("outputTokens")
    public Double outputTokens() {
      return outputTokens;
    }

    /**
     * 总积分
     */
    @JsonProperty("totalPoints")
    public Double totalPoints() {
      return totalPoints;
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItemReadFilesItem {
    @JsonProperty("url")
    private String url;

    @JsonProperty("name")
    private String name;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItemReadFilesItem() {}

    @JsonProperty("url")
    public String url() {
      return url;
    }

    @JsonProperty("name")
    public String name() {
      return name;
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
  public static final class ChatRecordsListByAnchorResListItemAiResponseDataItem {
    @JsonProperty("moduleLogo")
    private String moduleLogo;

    @JsonProperty("moduleNameArgs")
    private Map<String, Object> moduleNameArgs;

    @JsonProperty("runningTime")
    private Double runningTime;

    @JsonProperty("firstTokenTime")
    private Double firstTokenTime;

    @JsonProperty("query")
    private String query;

    @JsonProperty("textOutput")
    private String textOutput;

    @JsonProperty("llmRequestIds")
    private List<String> llmRequestIds;

    @JsonProperty("agentPlanStatus")
    private String agentPlanStatus;

    @JsonProperty("agentPlanResult")
    private String agentPlanResult;

    @JsonProperty("error")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemError error;

    @JsonProperty("errorText")
    private String errorText;

    @JsonProperty("errorCaptured")
    private Boolean errorCaptured;

    @JsonProperty("isToolCall")
    private Boolean isToolCall;

    @JsonProperty("moderationRecords")
    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemModerationRecordsItem> moderationRecords;

    @JsonProperty("customInputs")
    private Map<String, Object> customInputs;

    @JsonProperty("customOutputs")
    private Map<String, Object> customOutputs;

    @JsonProperty("nodeInputs")
    private Map<String, Object> nodeInputs;

    @JsonProperty("nodeOutputs")
    private Map<String, Object> nodeOutputs;

    @Deprecated
    @JsonProperty("mergeSignId")
    private String mergeSignId;

    @JsonProperty("parentId")
    private String parentId;

    @JsonProperty("tokens")
    private Double tokens;

    @JsonProperty("inputTokens")
    private Double inputTokens;

    @JsonProperty("outputTokens")
    private Double outputTokens;

    @JsonProperty("cacheReadTokens")
    private Double cacheReadTokens;

    @JsonProperty("cacheCreationTokens")
    private Double cacheCreationTokens;

    @JsonProperty("modelId")
    private String modelId;

    @Deprecated
    @JsonProperty("model")
    private String model;

    @JsonProperty("contextTotalLen")
    private Double contextTotalLen;

    @JsonProperty("totalPoints")
    private Double totalPoints;

    @JsonProperty("childResponseCount")
    private Double childResponseCount;

    @JsonProperty("temperature")
    private Double temperature;

    @JsonProperty("maxToken")
    private Double maxToken;

    @JsonProperty("quoteList")
    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItem> quoteList;

    @JsonProperty("reasoningText")
    private String reasoningText;

    @Deprecated
    @JsonProperty("historyPreview")
    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemHistoryPreviewItem> historyPreview;

    @JsonProperty("finishReason")
    private String finishReason;

    @JsonProperty("embeddingModel")
    private String embeddingModel;

    @JsonProperty("embeddingTokens")
    private Double embeddingTokens;

    @JsonProperty("similarity")
    private Double similarity;

    @JsonProperty("limit")
    private Double limit;

    @JsonProperty("searchMode")
    private String searchMode;

    @JsonProperty("embeddingWeight")
    private Double embeddingWeight;

    @JsonProperty("datasetQueries")
    private List<String> datasetQueries;

    @JsonProperty("rerankModel")
    private String rerankModel;

    @JsonProperty("rerankWeight")
    private Double rerankWeight;

    @JsonProperty("reRankInputTokens")
    private Double reRankInputTokens;

    @JsonProperty("searchUsingReRank")
    private Boolean searchUsingReRank;

    @JsonProperty("retrievalResults")
    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItem> retrievalResults;

    @JsonProperty("concatLength")
    private Double concatLength;

    @JsonProperty("cqList")
    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemCqListItem> cqList;

    @JsonProperty("cqResult")
    private String cqResult;

    @JsonProperty("extractDescription")
    private String extractDescription;

    @JsonProperty("extractResult")
    private Map<String, Object> extractResult;

    @JsonProperty("params")
    private Map<String, Object> params;

    @JsonProperty("body")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemBody body;

    @JsonProperty("headers")
    private Map<String, Object> headers;

    @JsonProperty("httpResult")
    private Map<String, Object> httpResult;

    @JsonProperty("httpErrorResult")
    private Map<String, Object> httpErrorResult;

    @JsonProperty("toolInput")
    private Map<String, Object> toolInput;

    @JsonProperty("pluginOutput")
    private Map<String, Object> pluginOutput;

    @JsonProperty("pluginDetail")
    private List<Map<String, Object>> pluginDetail;

    @JsonProperty("toolParamsResult")
    private Map<String, Object> toolParamsResult;

    @JsonProperty("toolRes")
    private Object toolRes;

    @JsonProperty("ifElseResult")
    private String ifElseResult;

    @JsonProperty("toolCallInputTokens")
    private Double toolCallInputTokens;

    @JsonProperty("toolCallOutputTokens")
    private Double toolCallOutputTokens;

    @JsonProperty("toolDetail")
    private List<Map<String, Object>> toolDetail;

    @JsonProperty("toolStop")
    private Boolean toolStop;

    @JsonProperty("stepQuery")
    private String stepQuery;

    @JsonProperty("compressTextAgent")
    private ChatRecordsListByAnchorResListItemAiResponseDataItemCompressTextAgent compressTextAgent;

    @JsonProperty("codeLog")
    private String codeLog;

    @JsonProperty("readFilesResult")
    private String readFilesResult;

    @JsonProperty("readFiles")
    private List<ChatRecordsListByAnchorResListItemAiResponseDataItemReadFilesItem> readFiles;

    @JsonProperty("userSelectResult")
    private String userSelectResult;

    @JsonProperty("formInputResult")
    private Map<String, Object> formInputResult;

    @JsonProperty("updateVarResult")
    private List<Object> updateVarResult;

    @JsonProperty("loopResult")
    private List<Object> loopResult;

    @JsonProperty("loopInput")
    private List<Object> loopInput;

    @JsonProperty("loopDetail")
    private List<Map<String, Object>> loopDetail;

    @JsonProperty("loopInputValue")
    private Object loopInputValue;

    @JsonProperty("loopOutputValue")
    private Object loopOutputValue;

    @JsonProperty("parallelInput")
    private List<Object> parallelInput;

    @JsonProperty("parallelResult")
    private List<Object> parallelResult;

    @JsonProperty("parallelRunDetail")
    private List<Map<String, Object>> parallelRunDetail;

    @Deprecated
    @JsonProperty("parallelDetail")
    private List<Map<String, Object>> parallelDetail;

    @JsonProperty("loopRunInput")
    private Object loopRunInput;

    @JsonProperty("loopRunIterations")
    private Double loopRunIterations;

    @JsonProperty("loopRunHistory")
    private List<Map<String, Object>> loopRunHistory;

    @Deprecated
    @JsonProperty("loopRunDetail")
    private List<Map<String, Object>> loopRunDetail;

    @JsonProperty("childrenResponses")
    private List<Map<String, Object>> childrenResponses;

    @JsonProperty("toolId")
    private String toolId;

    @Deprecated
    @JsonProperty("extensionModel")
    private String extensionModel;

    @Deprecated
    @JsonProperty("extensionResult")
    private String extensionResult;

    @Deprecated
    @JsonProperty("extensionTokens")
    private Double extensionTokens;

    @JsonProperty("nodeId")
    private String nodeId;

    @JsonProperty("id")
    private String id;

    @JsonProperty("moduleType")
    private String moduleType;

    @JsonProperty("moduleName")
    private String moduleName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiResponseDataItem() {}

    /**
     * 模块 logo
     */
    @JsonProperty("moduleLogo")
    public String moduleLogo() {
      return moduleLogo;
    }

    /**
     * 模块名 i18n 插值参数
     */
    @JsonProperty("moduleNameArgs")
    public Map<String, Object> moduleNameArgs() {
      return moduleNameArgs;
    }

    /**
     * 运行时间: 秒
     */
    @JsonProperty("runningTime")
    public Double runningTime() {
      return runningTime;
    }

    /**
     * 首 token 响应时间: 秒
     */
    @JsonProperty("firstTokenTime")
    public Double firstTokenTime() {
      return firstTokenTime;
    }

    /**
     * 查询语句
     */
    @JsonProperty("query")
    public String query() {
      return query;
    }

    /**
     * 文本输出
     */
    @JsonProperty("textOutput")
    public String textOutput() {
      return textOutput;
    }

    /**
     * LLM 请求追踪 ID 列表
     */
    @JsonProperty("llmRequestIds")
    public List<String> llmRequestIds() {
      return llmRequestIds;
    }

    /**
     * Agent 计划节点状态
     * Allowed values: "set_plan", "update_plan", "ask_question".
     */
    @JsonProperty("agentPlanStatus")
    public String agentPlanStatus() {
      return agentPlanStatus;
    }

    /**
     * Agent 计划操作结果
     */
    @JsonProperty("agentPlanResult")
    public String agentPlanResult() {
      return agentPlanResult;
    }

    /**
     * 错误信息
     */
    @JsonProperty("error")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemError error() {
      return error;
    }

    /**
     * 错误文本
     */
    @JsonProperty("errorText")
    public String errorText() {
      return errorText;
    }

    /**
     * 错误已被 catch 分支捕获
     */
    @JsonProperty("errorCaptured")
    public Boolean errorCaptured() {
      return errorCaptured;
    }

    /**
     * 工具节点是否由模型工具调用调度；false 表示工作流直接执行，缺省兼容历史响应
     */
    @JsonProperty("isToolCall")
    public Boolean isToolCall() {
      return isToolCall;
    }

    /**
     * 节点内容审核拦截记录（仅应用写权限可见）
     */
    @JsonProperty("moderationRecords")
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemModerationRecordsItem> moderationRecords() {
      return moderationRecords;
    }

    /**
     * 自定义输入
     */
    @JsonProperty("customInputs")
    public Map<String, Object> customInputs() {
      return customInputs;
    }

    /**
     * 自定义输出
     */
    @JsonProperty("customOutputs")
    public Map<String, Object> customOutputs() {
      return customOutputs;
    }

    /**
     * 节点输入
     */
    @JsonProperty("nodeInputs")
    public Map<String, Object> nodeInputs() {
      return nodeInputs;
    }

    /**
     * 节点输出
     */
    @JsonProperty("nodeOutputs")
    public Map<String, Object> nodeOutputs() {
      return nodeOutputs;
    }

    /**
     * 旧版合并签名 ID
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("mergeSignId")
    public String mergeSignId() {
      return mergeSignId;
    }

    @JsonProperty("parentId")
    public String parentId() {
      return parentId;
    }

    /**
     * 总 token
     */
    @JsonProperty("tokens")
    public Double tokens() {
      return tokens;
    }

    /**
     * 输入 token
     */
    @JsonProperty("inputTokens")
    public Double inputTokens() {
      return inputTokens;
    }

    /**
     * 输出 token
     */
    @JsonProperty("outputTokens")
    public Double outputTokens() {
      return outputTokens;
    }

    /**
     * 输入中缓存读取 token
     */
    @JsonProperty("cacheReadTokens")
    public Double cacheReadTokens() {
      return cacheReadTokens;
    }

    /**
     * 输入中缓存创建 token
     */
    @JsonProperty("cacheCreationTokens")
    public Double cacheCreationTokens() {
      return cacheCreationTokens;
    }

    /**
     * 模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 旧模型标识
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 上下文总长度
     */
    @JsonProperty("contextTotalLen")
    public Double contextTotalLen() {
      return contextTotalLen;
    }

    /**
     * 总积分
     */
    @JsonProperty("totalPoints")
    public Double totalPoints() {
      return totalPoints;
    }

    @JsonProperty("childResponseCount")
    public Double childResponseCount() {
      return childResponseCount;
    }

    /**
     * 温度
     */
    @JsonProperty("temperature")
    public Double temperature() {
      return temperature;
    }

    /**
     * 最大 token
     */
    @JsonProperty("maxToken")
    public Double maxToken() {
      return maxToken;
    }

    /**
     * 知识库引用列表
     */
    @JsonProperty("quoteList")
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemQuoteListItem> quoteList() {
      return quoteList;
    }

    /**
     * 思考文本
     */
    @JsonProperty("reasoningText")
    public String reasoningText() {
      return reasoningText;
    }

    /**
     * 上下文预览
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("historyPreview")
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemHistoryPreviewItem> historyPreview() {
      return historyPreview;
    }

    /**
     * 模型完成原因
     * Allowed values: "error", "close", "abnormal_close", "stop", "length", "tool_calls", "content_filter", "function_call".
     */
    @JsonProperty("finishReason")
    public String finishReason() {
      return finishReason;
    }

    /**
     * 嵌入模型
     */
    @JsonProperty("embeddingModel")
    public String embeddingModel() {
      return embeddingModel;
    }

    /**
     * 嵌入 token
     */
    @JsonProperty("embeddingTokens")
    public Double embeddingTokens() {
      return embeddingTokens;
    }

    /**
     * 相似度
     */
    @JsonProperty("similarity")
    public Double similarity() {
      return similarity;
    }

    /**
     * 限制
     */
    @JsonProperty("limit")
    public Double limit() {
      return limit;
    }

    /**
     * 搜索模式
     * Allowed values: "embedding", "fullTextRecall", "mixedRecall", "unknown".
     */
    @JsonProperty("searchMode")
    public String searchMode() {
      return searchMode;
    }

    /**
     * 嵌入权重
     */
    @JsonProperty("embeddingWeight")
    public Double embeddingWeight() {
      return embeddingWeight;
    }

    /**
     * 检索词
     */
    @JsonProperty("datasetQueries")
    public List<String> datasetQueries() {
      return datasetQueries;
    }

    /**
     * 重排模型
     */
    @JsonProperty("rerankModel")
    public String rerankModel() {
      return rerankModel;
    }

    /**
     * 重排权重
     */
    @JsonProperty("rerankWeight")
    public Double rerankWeight() {
      return rerankWeight;
    }

    /**
     * 重排输入 token
     */
    @JsonProperty("reRankInputTokens")
    public Double reRankInputTokens() {
      return reRankInputTokens;
    }

    /**
     * 使用重排
     */
    @JsonProperty("searchUsingReRank")
    public Boolean searchUsingReRank() {
      return searchUsingReRank;
    }

    /**
     * 融合候选集（去重/过滤前），仅重排开启时记录
     */
    @JsonProperty("retrievalResults")
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemRetrievalResultsItem> retrievalResults() {
      return retrievalResults;
    }

    @JsonProperty("concatLength")
    public Double concatLength() {
      return concatLength;
    }

    /**
     * 分类问题列表
     */
    @JsonProperty("cqList")
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemCqListItem> cqList() {
      return cqList;
    }

    /**
     * 分类结果
     */
    @JsonProperty("cqResult")
    public String cqResult() {
      return cqResult;
    }

    /**
     * 提取描述
     */
    @JsonProperty("extractDescription")
    public String extractDescription() {
      return extractDescription;
    }

    /**
     * 提取结果
     */
    @JsonProperty("extractResult")
    public Map<String, Object> extractResult() {
      return extractResult;
    }

    /**
     * 请求参数
     */
    @JsonProperty("params")
    public Map<String, Object> params() {
      return params;
    }

    /**
     * 请求体
     */
    @JsonProperty("body")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemBody body() {
      return body;
    }

    /**
     * 请求头
     */
    @JsonProperty("headers")
    public Map<String, Object> headers() {
      return headers;
    }

    /**
     * 请求结果
     */
    @JsonProperty("httpResult")
    public Map<String, Object> httpResult() {
      return httpResult;
    }

    /**
     * 请求失败结果
     */
    @JsonProperty("httpErrorResult")
    public Map<String, Object> httpErrorResult() {
      return httpErrorResult;
    }

    /**
     * 工具输入
     */
    @JsonProperty("toolInput")
    public Map<String, Object> toolInput() {
      return toolInput;
    }

    /**
     * 插件输出
     */
    @JsonProperty("pluginOutput")
    public Map<String, Object> pluginOutput() {
      return pluginOutput;
    }

    /**
     * 插件执行详情（递归节点响应）
     */
    @JsonProperty("pluginDetail")
    public List<Map<String, Object>> pluginDetail() {
      return pluginDetail;
    }

    /**
     * 工具参数结果
     */
    @JsonProperty("toolParamsResult")
    public Map<String, Object> toolParamsResult() {
      return toolParamsResult;
    }

    /**
     * 工具响应
     */
    @JsonProperty("toolRes")
    public Object toolRes() {
      return toolRes;
    }

    /**
     * 判断器结果
     */
    @JsonProperty("ifElseResult")
    public String ifElseResult() {
      return ifElseResult;
    }

    /**
     * 工具调用输入 token
     */
    @JsonProperty("toolCallInputTokens")
    public Double toolCallInputTokens() {
      return toolCallInputTokens;
    }

    /**
     * 工具调用输出 token
     */
    @JsonProperty("toolCallOutputTokens")
    public Double toolCallOutputTokens() {
      return toolCallOutputTokens;
    }

    /**
     * 工具执行详情（递归节点响应）
     */
    @JsonProperty("toolDetail")
    public List<Map<String, Object>> toolDetail() {
      return toolDetail;
    }

    @JsonProperty("toolStop")
    public Boolean toolStop() {
      return toolStop;
    }

    /**
     * 步骤查询
     */
    @JsonProperty("stepQuery")
    public String stepQuery() {
      return stepQuery;
    }

    /**
     * 压缩文本Agent
     */
    @JsonProperty("compressTextAgent")
    public ChatRecordsListByAnchorResListItemAiResponseDataItemCompressTextAgent compressTextAgent() {
      return compressTextAgent;
    }

    /**
     * 代码日志
     */
    @JsonProperty("codeLog")
    public String codeLog() {
      return codeLog;
    }

    /**
     * 文件读取结果
     */
    @JsonProperty("readFilesResult")
    public String readFilesResult() {
      return readFilesResult;
    }

    @JsonProperty("readFiles")
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItemReadFilesItem> readFiles() {
      return readFiles;
    }

    /**
     * 用户选择结果
     */
    @JsonProperty("userSelectResult")
    public String userSelectResult() {
      return userSelectResult;
    }

    /**
     * 表单输入结果
     */
    @JsonProperty("formInputResult")
    public Map<String, Object> formInputResult() {
      return formInputResult;
    }

    /**
     * 更新变量结果
     */
    @JsonProperty("updateVarResult")
    public List<Object> updateVarResult() {
      return updateVarResult;
    }

    /**
     * 循环结果
     */
    @JsonProperty("loopResult")
    public List<Object> loopResult() {
      return loopResult;
    }

    /**
     * 循环输入
     */
    @JsonProperty("loopInput")
    public List<Object> loopInput() {
      return loopInput;
    }

    /**
     * 循环详情（递归节点响应）
     */
    @JsonProperty("loopDetail")
    public List<Map<String, Object>> loopDetail() {
      return loopDetail;
    }

    /**
     * 循环输入值
     */
    @JsonProperty("loopInputValue")
    public Object loopInputValue() {
      return loopInputValue;
    }

    /**
     * 循环输出值
     */
    @JsonProperty("loopOutputValue")
    public Object loopOutputValue() {
      return loopOutputValue;
    }

    /**
     * 并行输入
     */
    @JsonProperty("parallelInput")
    public List<Object> parallelInput() {
      return parallelInput;
    }

    /**
     * 并行结果
     */
    @JsonProperty("parallelResult")
    public List<Object> parallelResult() {
      return parallelResult;
    }

    /**
     * 各任务执行摘要（成功/失败状态）
     */
    @JsonProperty("parallelRunDetail")
    public List<Map<String, Object>> parallelRunDetail() {
      return parallelRunDetail;
    }

    /**
     * 成功任务子工作流完整响应列表
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("parallelDetail")
    public List<Map<String, Object>> parallelDetail() {
      return parallelDetail;
    }

    /**
     * loopRun 循环输入（数组或条件模式标记）
     */
    @JsonProperty("loopRunInput")
    public Object loopRunInput() {
      return loopRunInput;
    }

    /**
     * loopRun 实际执行轮数
     */
    @JsonProperty("loopRunIterations")
    public Double loopRunIterations() {
      return loopRunIterations;
    }

    /**
     * loopRun 每轮快照
     */
    @JsonProperty("loopRunHistory")
    public List<Map<String, Object>> loopRunHistory() {
      return loopRunHistory;
    }

    /**
     * loopRun 各轮子工作流节点响应聚合
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("loopRunDetail")
    public List<Map<String, Object>> loopRunDetail() {
      return loopRunDetail;
    }

    /**
     * 子节点响应
     */
    @JsonProperty("childrenResponses")
    public List<Map<String, Object>> childrenResponses() {
      return childrenResponses;
    }

    /**
     * 工具 ID
     */
    @JsonProperty("toolId")
    public String toolId() {
      return toolId;
    }

    /**
     * 扩展模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("extensionModel")
    public String extensionModel() {
      return extensionModel;
    }

    /**
     * 扩展结果
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("extensionResult")
    public String extensionResult() {
      return extensionResult;
    }

    /**
     * 扩展 token
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("extensionTokens")
    public Double extensionTokens() {
      return extensionTokens;
    }

    @JsonProperty("nodeId")
    public String nodeId() {
      return nodeId;
    }

    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * Allowed values: "emptyNode", "globalVariable", "comment", "workflowStart", "chatNode", "datasetSearchNode", "datasetConcatNode", "answerNode", "classifyQuestion", "contentExtract", "httpRequest468", "pluginInput", "pluginOutput", "cfr", "agent", "tools", "stopTool", "toolParams", "ifElseNode", "variableUpdate", "code", "textEditor", "customFeedback", "readFiles", "userSelect", "loop", "loopStart", "loopEnd", "parallelRun", "loopRun", "loopRunStart", "loopRunBreak", "formInput", "tool", "toolSet", "appModule", "pluginModule", "app".
     */
    @JsonProperty("moduleType")
    public String moduleType() {
      return moduleType;
    }

    @JsonProperty("moduleName")
    public String moduleName() {
      return moduleName;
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
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ScoreItem() {}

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
   * ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSourceCapabilities capabilities() {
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
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1 {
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

    private List<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ScoreItem> score;

    private Double legacyScore;

    @JsonProperty("metadata")
    private Map<String, Object> metadata;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("synonymMappings")
    private Map<String, String> synonymMappings;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSource externalSource;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1() {}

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
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1ExternalSource externalSource() {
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

  /**
   * ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSource() {}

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
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSourceCapabilities capabilities() {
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
   * 音视频片段时间轴元数据
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2Metadata {
    @JsonProperty("startSeconds")
    private Double startSeconds;

    @JsonProperty("endSeconds")
    private Double endSeconds;

    @JsonProperty("title")
    private String title;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2Metadata() {}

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
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ScoreItem() {}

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
   * 搜索数据引用响应项（精简）
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2 {
    @JsonProperty("id")
    private String id;

    @JsonProperty("chunkIndex")
    private Double chunkIndex;

    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("collectionId")
    private String collectionId;

    @JsonProperty("collectionType")
    private String collectionType;

    @JsonProperty("sourceId")
    private String sourceId;

    @JsonProperty("sourceName")
    private String sourceName;

    @JsonProperty("externalSource")
    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSource externalSource;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("q")
    private String q;

    @JsonProperty("metadata")
    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2Metadata metadata;

    private List<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ScoreItem> score;

    private Double legacyScore;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2() {}

    /**
     * 数据 ID（原生知识库为 ObjectId，外部知识库为稳定引用 ID）
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 块索引
     */
    @JsonProperty("chunkIndex")
    public Double chunkIndex() {
      return chunkIndex;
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
     * 集合类型
     * Allowed values: "folder", "virtual", "file", "link", "externalFile", "apiFile", "images", "audio", "video".
     */
    @JsonProperty("collectionType")
    public String collectionType() {
      return collectionType;
    }

    /**
     * 来源 ID
     */
    @JsonProperty("sourceId")
    public String sourceId() {
      return sourceId;
    }

    /**
     * 来源名称
     */
    @JsonProperty("sourceName")
    public String sourceName() {
      return sourceName;
    }

    /**
     * 第三方知识库的文档、分块和可用回源能力
     */
    @JsonProperty("externalSource")
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ExternalSource externalSource() {
      return externalSource;
    }

    /**
     * 检索排名
     */
    @JsonProperty("retrievalRank")
    public Double retrievalRank() {
      return retrievalRank;
    }

    /**
     * 历史快照或内存调试模式下的分块正文（新写入外部知识库不持久化正文）
     */
    @JsonProperty("q")
    public String q() {
      return q;
    }

    /**
     * 音视频片段时间轴元数据
     */
    @JsonProperty("metadata")
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2Metadata metadata() {
      return metadata;
    }

    /**
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ScoreItem> score() {
      return score;
    }

    @JsonGetter("score")
    Object serializeScore() {
      return this.legacyScore != null ? this.legacyScore : this.score;
    }

    @JsonSetter("score")
    void deserializeScore(JsonNode value) {
      if (value == null || value.isNull()) {
        this.score = null;
        this.legacyScore = null;
      } else if (value.isArray()) {
        try {
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ScoreItem>>() {}.getType());
        } catch (Exception ignored) {
          this.score = null;
        }
        this.legacyScore = null;
      } else if (value.isNumber()) {
        this.score = Collections.emptyList();
        this.legacyScore = Double.valueOf(value.asDouble());
      }
    }

    /**
     * Returns the historical scalar numeric value for score when present instead of structured items.
     */
    @JsonIgnore
    public Optional<Double> legacyScore() {
      return Optional.ofNullable(legacyScore);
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

  public static final class ChatRecordsListByAnchorResListItemAiTotalQuoteListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItemAiTotalQuoteListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItemAiTotalQuoteListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItemAiTotalQuoteListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("q");
    }

    public Optional<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAiToolCiteLinksItem {
    @JsonProperty("name")
    private String name;

    @JsonProperty("url")
    private String url;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiToolCiteLinksItem() {}

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("url")
    public String url() {
      return url;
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
  public static final class ChatRecordsListByAnchorResListItemAiErrorText {
    @JsonProperty("moduleName")
    private String moduleName;

    @JsonProperty("errorText")
    private String errorText;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAiErrorText() {}

    @JsonProperty("moduleName")
    public String moduleName() {
      return moduleName;
    }

    @JsonProperty("errorText")
    public String errorText() {
      return errorText;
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
   * ChatRecordsListByAnchorResListItem Ai variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsListByAnchorResListItemAi {
    @JsonProperty("obj")
    private String obj;

    @JsonProperty("value")
    private List<ChatRecordsListByAnchorResListItemAiValueItem> value;

    @JsonProperty("memories")
    private Map<String, Object> memories;

    @JsonProperty("userGoodFeedback")
    private String userGoodFeedback;

    @JsonProperty("userBadFeedback")
    private String userBadFeedback;

    @JsonProperty("customFeedbacks")
    private List<String> customFeedbacks;

    @JsonProperty("adminFeedback")
    private ChatRecordsListByAnchorResListItemAiAdminFeedback adminFeedback;

    @JsonProperty("isFeedbackRead")
    private Boolean isFeedbackRead;

    @JsonProperty("durationSeconds")
    private Double durationSeconds;

    @JsonProperty("errorMsg")
    private String errorMsg;

    @JsonProperty("citeCollectionIds")
    private List<String> citeCollectionIds;

    @JsonProperty("responseData")
    private List<ChatRecordsListByAnchorResListItemAiResponseDataItem> responseData;

    @JsonProperty("useAgentSandbox")
    private Boolean useAgentSandbox;

    @JsonProperty("totalQuoteList")
    private List<ChatRecordsListByAnchorResListItemAiTotalQuoteListItem> totalQuoteList;

    @JsonProperty("toolCiteLinks")
    private List<ChatRecordsListByAnchorResListItemAiToolCiteLinksItem> toolCiteLinks;

    @JsonProperty("errorText")
    private ChatRecordsListByAnchorResListItemAiErrorText errorText;

    @Deprecated
    @JsonProperty("llmModuleAccount")
    private Double llmModuleAccount;

    @Deprecated
    @JsonProperty("historyPreviewLength")
    private Double historyPreviewLength;

    @JsonProperty("_id")
    private String id_;

    @JsonProperty("dataId")
    private String dataId;

    @Deprecated
    @JsonProperty("id")
    private String id;

    @JsonProperty("time")
    private String time;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsListByAnchorResListItemAi() {}

    /**
     * Fixed value: "AI".
     */
    @JsonProperty("obj")
    public String obj() {
      return obj;
    }

    @JsonProperty("value")
    public List<ChatRecordsListByAnchorResListItemAiValueItem> value() {
      return value;
    }

    @JsonProperty("memories")
    public Map<String, Object> memories() {
      return memories;
    }

    @JsonProperty("userGoodFeedback")
    public String userGoodFeedback() {
      return userGoodFeedback;
    }

    @JsonProperty("userBadFeedback")
    public String userBadFeedback() {
      return userBadFeedback;
    }

    @JsonProperty("customFeedbacks")
    public List<String> customFeedbacks() {
      return customFeedbacks;
    }

    @JsonProperty("adminFeedback")
    public ChatRecordsListByAnchorResListItemAiAdminFeedback adminFeedback() {
      return adminFeedback;
    }

    @JsonProperty("isFeedbackRead")
    public Boolean isFeedbackRead() {
      return isFeedbackRead;
    }

    @JsonProperty("durationSeconds")
    public Double durationSeconds() {
      return durationSeconds;
    }

    @JsonProperty("errorMsg")
    public String errorMsg() {
      return errorMsg;
    }

    @JsonProperty("citeCollectionIds")
    public List<String> citeCollectionIds() {
      return citeCollectionIds;
    }

    /**
     * 节点响应
     */
    @JsonProperty("responseData")
    public List<ChatRecordsListByAnchorResListItemAiResponseDataItem> responseData() {
      return responseData;
    }

    @JsonProperty("useAgentSandbox")
    public Boolean useAgentSandbox() {
      return useAgentSandbox;
    }

    @JsonProperty("totalQuoteList")
    public List<ChatRecordsListByAnchorResListItemAiTotalQuoteListItem> totalQuoteList() {
      return totalQuoteList;
    }

    @JsonProperty("toolCiteLinks")
    public List<ChatRecordsListByAnchorResListItemAiToolCiteLinksItem> toolCiteLinks() {
      return toolCiteLinks;
    }

    @JsonProperty("errorText")
    public ChatRecordsListByAnchorResListItemAiErrorText errorText() {
      return errorText;
    }

    /**
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("llmModuleAccount")
    public Double llmModuleAccount() {
      return llmModuleAccount;
    }

    /**
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("historyPreviewLength")
    public Double historyPreviewLength() {
      return historyPreviewLength;
    }

    /**
     * ObjectId
     */
    @JsonProperty("_id")
    public String id_() {
      return id_;
    }

    /**
     * 聊天业务标识，用于消息详情、反馈及轮次关联，推荐使用此字段
     */
    @JsonProperty("dataId")
    public String dataId() {
      return dataId;
    }

    /**
     * 兼容旧客户端的 dataId 别名；已弃用，请使用 dataId
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("time")
    public String time() {
      return time;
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

  public static final class ChatRecordsListByAnchorResListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsListByAnchorResListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsListByAnchorResListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsListByAnchorResListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isHuman() {
      return rawJson != null && rawJson.isObject() && "Human".equals(rawJson.path("obj").asText(""));
    }

    public Optional<ChatRecordsListByAnchorResListItemHuman> asHuman() {
      if (!isHuman()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemHuman.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isSystem() {
      return rawJson != null && rawJson.isObject() && "System".equals(rawJson.path("obj").asText(""));
    }

    public Optional<ChatRecordsListByAnchorResListItemSystem> asSystem() {
      if (!isSystem()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemSystem.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isAi() {
      return rawJson != null && rawJson.isObject() && "AI".equals(rawJson.path("obj").asText(""));
    }

    public Optional<ChatRecordsListByAnchorResListItemAi> asAi() {
      if (!isAi()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsListByAnchorResListItemAi.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }
}
