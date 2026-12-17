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
 * ChatInitRes represents the response payload for {@code chat.init} (GET /core/chat/init).
 */
public final class ChatInitRes {
  private final JsonNode rawJson;

  @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
  public ChatInitRes(JsonNode rawJson) {
    this.rawJson = rawJson;
  }

  public static ChatInitRes fromJson(JsonNode rawJson) {
    return new ChatInitRes(rawJson);
  }

  @JsonValue
  public JsonNode rawJson() {
    return rawJson;
  }

  public boolean isWorkflowBuilder() {
    return rawJson != null && rawJson.isObject() && "workflowBuilder".equals(rawJson.path("sourceType").asText("")) && rawJson.has("appId") && rawJson.has("sourceType");
  }

  public Optional<WorkflowBuilderVariant> asWorkflowBuilder() {
    if (!isWorkflowBuilder()) {
      return Optional.empty();
    }
    try {
      return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariant.class));
    } catch (Exception ignored) {
      return Optional.empty();
    }
  }

  public boolean isChatAgentHelper() {
    return rawJson != null && rawJson.isObject() && "chatAgentHelper".equals(rawJson.path("sourceType").asText("")) && rawJson.has("appId") && rawJson.has("sourceType");
  }

  public Optional<ChatAgentHelperVariant> asChatAgentHelper() {
    if (!isChatAgentHelper()) {
      return Optional.empty();
    }
    try {
      return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariant.class));
    } catch (Exception ignored) {
      return Optional.empty();
    }
  }

  public boolean isVariant3() {
    return rawJson != null && rawJson.isObject() && !("workflowBuilder".equals(rawJson.path("sourceType").asText(""))) && !("chatAgentHelper".equals(rawJson.path("sourceType").asText(""))) && rawJson.has("appId");
  }

  public Optional<Variant3Variant> asVariant3() {
    if (!isVariant3()) {
      return Optional.empty();
    }
    try {
      return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3Variant.class));
    } catch (Exception ignored) {
      return Optional.empty();
    }
  }

  public boolean isVariant4() {
    return rawJson != null && rawJson.isObject() && !("workflowBuilder".equals(rawJson.path("sourceType").asText(""))) && !("chatAgentHelper".equals(rawJson.path("sourceType").asText(""))) && rawJson.has("skillId");
  }

  public Optional<Variant4Variant> asVariant4() {
    if (!isVariant4()) {
      return Optional.empty();
    }
    try {
      return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4Variant.class));
    } catch (Exception ignored) {
      return Optional.empty();
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem() {}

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
  public static final class WorkflowBuilderVariantActiveInterruptsItemUserSelectParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("userSelectOptions")
    private List<WorkflowBuilderVariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem> userSelectOptions;

    @JsonProperty("userSelectedVal")
    private String userSelectedVal;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemUserSelectParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("userSelectOptions")
    public List<WorkflowBuilderVariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem> userSelectOptions() {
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
   * WorkflowBuilderVariantActiveInterruptsItem UserSelect variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantActiveInterruptsItemUserSelect {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private WorkflowBuilderVariantActiveInterruptsItemUserSelectParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemUserSelect() {}

    /**
     * Fixed value: "userSelect".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public WorkflowBuilderVariantActiveInterruptsItemUserSelectParams params() {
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
  public static final class WorkflowBuilderVariantActiveInterruptsItemUserInputParamsInputFormItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemUserInputParamsInputFormItemListItem() {}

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
  public static final class WorkflowBuilderVariantActiveInterruptsItemUserInputParamsInputFormItem {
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
    private List<WorkflowBuilderVariantActiveInterruptsItemUserInputParamsInputFormItemListItem> list;

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemUserInputParamsInputFormItem() {}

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
    public List<WorkflowBuilderVariantActiveInterruptsItemUserInputParamsInputFormItemListItem> list() {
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
  public static final class WorkflowBuilderVariantActiveInterruptsItemUserInputParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("inputForm")
    private List<WorkflowBuilderVariantActiveInterruptsItemUserInputParamsInputFormItem> inputForm;

    @Deprecated
    @JsonProperty("submitted")
    private Boolean submitted;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemUserInputParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("inputForm")
    public List<WorkflowBuilderVariantActiveInterruptsItemUserInputParamsInputFormItem> inputForm() {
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
   * WorkflowBuilderVariantActiveInterruptsItem UserInput variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantActiveInterruptsItemUserInput {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private WorkflowBuilderVariantActiveInterruptsItemUserInputParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemUserInput() {}

    /**
     * Fixed value: "userInput".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public WorkflowBuilderVariantActiveInterruptsItemUserInputParams params() {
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
  public static final class WorkflowBuilderVariantActiveInterruptsItemPaymentPauseParams {
    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemPaymentPauseParams() {}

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
   * WorkflowBuilderVariantActiveInterruptsItem PaymentPause variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantActiveInterruptsItemPaymentPause {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private WorkflowBuilderVariantActiveInterruptsItemPaymentPauseParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemPaymentPause() {}

    /**
     * Fixed value: "paymentPause".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public WorkflowBuilderVariantActiveInterruptsItemPaymentPauseParams params() {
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
  public static final class WorkflowBuilderVariantActiveInterruptsItemAgentAskParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemAgentAskParams() {}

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
   * WorkflowBuilderVariantActiveInterruptsItem AgentAsk variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantActiveInterruptsItemAgentAsk {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private WorkflowBuilderVariantActiveInterruptsItemAgentAskParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemAgentAsk() {}

    /**
     * Fixed value: "agentAsk".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public WorkflowBuilderVariantActiveInterruptsItemAgentAskParams params() {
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
  public static final class WorkflowBuilderVariantActiveInterruptsItemWorkflowBuilderPreviewParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemWorkflowBuilderPreviewParams() {}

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
   * WorkflowBuilderVariantActiveInterruptsItem WorkflowBuilderPreview variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantActiveInterruptsItemWorkflowBuilderPreview {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private WorkflowBuilderVariantActiveInterruptsItemWorkflowBuilderPreviewParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantActiveInterruptsItemWorkflowBuilderPreview() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public WorkflowBuilderVariantActiveInterruptsItemWorkflowBuilderPreviewParams params() {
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

  public static final class WorkflowBuilderVariantActiveInterruptsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public WorkflowBuilderVariantActiveInterruptsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static WorkflowBuilderVariantActiveInterruptsItem fromJson(JsonNode rawJson) {
      return new WorkflowBuilderVariantActiveInterruptsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isUserSelect() {
      return rawJson != null && rawJson.isObject() && "userSelect".equals(rawJson.path("type").asText(""));
    }

    public Optional<WorkflowBuilderVariantActiveInterruptsItemUserSelect> asUserSelect() {
      if (!isUserSelect()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariantActiveInterruptsItemUserSelect.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isUserInput() {
      return rawJson != null && rawJson.isObject() && "userInput".equals(rawJson.path("type").asText(""));
    }

    public Optional<WorkflowBuilderVariantActiveInterruptsItemUserInput> asUserInput() {
      if (!isUserInput()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariantActiveInterruptsItemUserInput.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isPaymentPause() {
      return rawJson != null && rawJson.isObject() && "paymentPause".equals(rawJson.path("type").asText(""));
    }

    public Optional<WorkflowBuilderVariantActiveInterruptsItemPaymentPause> asPaymentPause() {
      if (!isPaymentPause()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariantActiveInterruptsItemPaymentPause.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isAgentAsk() {
      return rawJson != null && rawJson.isObject() && "agentAsk".equals(rawJson.path("type").asText(""));
    }

    public Optional<WorkflowBuilderVariantActiveInterruptsItemAgentAsk> asAgentAsk() {
      if (!isAgentAsk()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariantActiveInterruptsItemAgentAsk.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreview() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText(""));
    }

    public Optional<WorkflowBuilderVariantActiveInterruptsItemWorkflowBuilderPreview> asWorkflowBuilderPreview() {
      if (!isWorkflowBuilderPreview()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariantActiveInterruptsItemWorkflowBuilderPreview.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 开场白配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigWelcomeConfig {
    @JsonProperty("welcomeText")
    private String welcomeText;

    @JsonProperty("welcomeQuestions")
    private List<String> welcomeQuestions;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigWelcomeConfig() {}

    /**
     * 新会话开始时展示给用户的欢迎语
     */
    @JsonProperty("welcomeText")
    public String welcomeText() {
      return welcomeText;
    }

    /**
     * 开场白下方展示的预设问题列表
     */
    @JsonProperty("welcomeQuestions")
    public List<String> welcomeQuestions() {
      return welcomeQuestions;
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
  public static final class WorkflowBuilderVariantAppChatConfigVariablesItemMarkListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private Double value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigVariablesItemMarkListItem() {}

    /**
     * 刻度展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 刻度值
     */
    @JsonProperty("value")
    public Double value() {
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
  public static final class WorkflowBuilderVariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel() {}

    /**
     * 知识库绑定的向量模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 知识库使用的向量模型（兼容历史数据）
     */
    @JsonProperty("model")
    public String model() {
      return model;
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
  public static final class WorkflowBuilderVariantAppChatConfigVariablesItemDatasetOptionsItem {
    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("name")
    private String name;

    @JsonProperty("vectorModel")
    private WorkflowBuilderVariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel vectorModel;

    @JsonProperty("error")
    private String error;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigVariablesItemDatasetOptionsItem() {}

    /**
     * 可选知识库 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 可选知识库头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 可选知识库名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("vectorModel")
    public WorkflowBuilderVariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel vectorModel() {
      return vectorModel;
    }

    @JsonProperty("error")
    public String error() {
      return error;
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
   * 变量在编辑器中的自定义输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigVariablesItemCustomInputConfig {
    @JsonProperty("selectValueTypeList")
    private List<String> selectValueTypeList;

    @JsonProperty("showDefaultValue")
    private Boolean showDefaultValue;

    @JsonProperty("showDescription")
    private Boolean showDescription;

    @JsonProperty("hideBottomDivider")
    private Boolean hideBottomDivider;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigVariablesItemCustomInputConfig() {}

    /**
     * 自定义输入允许选择的数据类型列表
     */
    @JsonProperty("selectValueTypeList")
    public List<String> selectValueTypeList() {
      return selectValueTypeList;
    }

    /**
     * 是否在编辑器中展示默认值配置
     */
    @JsonProperty("showDefaultValue")
    public Boolean showDefaultValue() {
      return showDefaultValue;
    }

    /**
     * 是否在编辑器中展示字段说明配置
     */
    @JsonProperty("showDescription")
    public Boolean showDescription() {
      return showDescription;
    }

    /**
     * 是否隐藏变量编辑区域底部分割线
     */
    @JsonProperty("hideBottomDivider")
    public Boolean hideBottomDivider() {
      return hideBottomDivider;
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
  public static final class WorkflowBuilderVariantAppChatConfigVariablesItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    @JsonProperty("icon")
    private String icon;

    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigVariablesItemListItem() {}

    /**
     * 变量选项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量选项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 变量选项图标
     */
    @JsonProperty("icon")
    public String icon() {
      return icon;
    }

    /**
     * 变量选项说明
     */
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigVariablesItemEnumsItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("label")
    private String label;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigVariablesItemEnumsItem() {}

    /**
     * 枚举项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 枚举项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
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
   * 应用对话变量配置项
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigVariablesItem {
    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("canSelectFile")
    private Boolean canSelectFile;

    @JsonProperty("customPdfParse")
    private Boolean customPdfParse;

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

    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("valueType")
    private String valueType;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("defaultValue")
    private Object defaultValue;

    @JsonProperty("referencePlaceholder")
    private String referencePlaceholder;

    @JsonProperty("isRichText")
    private Boolean isRichText;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("maxLength")
    private Long maxLength;

    @JsonProperty("minLength")
    private Long minLength;

    @JsonProperty("markList")
    private List<WorkflowBuilderVariantAppChatConfigVariablesItemMarkListItem> markList;

    @JsonProperty("step")
    private Double step;

    @JsonProperty("max")
    private Double max;

    @JsonProperty("min")
    private Double min;

    @JsonProperty("precision")
    private Double precision;

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    @JsonProperty("timeGranularity")
    private String timeGranularity;

    @JsonProperty("timeRangeStart")
    private String timeRangeStart;

    @JsonProperty("timeRangeEnd")
    private String timeRangeEnd;

    @JsonProperty("datasetOptions")
    private List<WorkflowBuilderVariantAppChatConfigVariablesItemDatasetOptionsItem> datasetOptions;

    @JsonProperty("customInputConfig")
    private WorkflowBuilderVariantAppChatConfigVariablesItemCustomInputConfig customInputConfig;

    @JsonProperty("type")
    private String type;

    @JsonProperty("description")
    private String description;

    @JsonProperty("list")
    private List<WorkflowBuilderVariantAppChatConfigVariablesItemListItem> list;

    @Deprecated
    @JsonProperty("enums")
    private List<WorkflowBuilderVariantAppChatConfigVariablesItemEnumsItem> enums;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigVariablesItem() {}

    /**
     * 该变量允许选择的最大文件数量
     */
    @JsonProperty("maxFiles")
    public Long maxFiles() {
      return maxFiles;
    }

    /**
     * 该变量是否允许选择普通文件
     */
    @JsonProperty("canSelectFile")
    public Boolean canSelectFile() {
      return canSelectFile;
    }

    /**
     * 是否使用自定义 PDF 解析配置
     */
    @JsonProperty("customPdfParse")
    public Boolean customPdfParse() {
      return customPdfParse;
    }

    /**
     * 该变量是否允许选择图片
     */
    @JsonProperty("canSelectImg")
    public Boolean canSelectImg() {
      return canSelectImg;
    }

    /**
     * 该变量是否允许选择视频
     */
    @JsonProperty("canSelectVideo")
    public Boolean canSelectVideo() {
      return canSelectVideo;
    }

    /**
     * 该变量是否允许选择音频
     */
    @JsonProperty("canSelectAudio")
    public Boolean canSelectAudio() {
      return canSelectAudio;
    }

    /**
     * 该变量是否允许选择自定义扩展名文件
     */
    @JsonProperty("canSelectCustomFileExtension")
    public Boolean canSelectCustomFileExtension() {
      return canSelectCustomFileExtension;
    }

    /**
     * 该变量允许选择的自定义文件扩展名列表
     */
    @JsonProperty("customFileExtensionList")
    public List<String> customFileExtensionList() {
      return customFileExtensionList;
    }

    /**
     * 变量键名，用于在提示词或工作流中引用该输入
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 变量展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量值的数据类型
     * Allowed values: "string", "number", "boolean", "object", "arrayString", "arrayNumber", "arrayBoolean", "arrayObject", "arrayAny", "any", "chatHistory", "datasetQuote", "dynamic", "selectDataset", "selectApp".
     */
    @JsonProperty("valueType")
    public String valueType() {
      return valueType;
    }

    /**
     * 该变量是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 变量默认值
     */
    @JsonProperty("defaultValue")
    public Object defaultValue() {
      return defaultValue;
    }

    /**
     * 引用变量时展示的占位提示
     */
    @JsonProperty("referencePlaceholder")
    public String referencePlaceholder() {
      return referencePlaceholder;
    }

    /**
     * 是否使用富文本编辑器输入
     */
    @JsonProperty("isRichText")
    public Boolean isRichText() {
      return isRichText;
    }

    /**
     * 变量输入框占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 文本变量最大输入长度
     */
    @JsonProperty("maxLength")
    public Long maxLength() {
      return maxLength;
    }

    /**
     * 文本变量最小输入长度
     */
    @JsonProperty("minLength")
    public Long minLength() {
      return minLength;
    }

    /**
     * 数值滑块变量的刻度配置
     */
    @JsonProperty("markList")
    public List<WorkflowBuilderVariantAppChatConfigVariablesItemMarkListItem> markList() {
      return markList;
    }

    /**
     * 数值变量步进值
     */
    @JsonProperty("step")
    public Double step() {
      return step;
    }

    /**
     * 数值变量最大值
     */
    @JsonProperty("max")
    public Double max() {
      return max;
    }

    /**
     * 数值变量最小值
     */
    @JsonProperty("min")
    public Double min() {
      return min;
    }

    /**
     * 数值变量小数精度
     */
    @JsonProperty("precision")
    public Double precision() {
      return precision;
    }

    /**
     * 该变量是否允许从本地上传文件
     */
    @JsonProperty("canLocalUpload")
    public Boolean canLocalUpload() {
      return canLocalUpload;
    }

    /**
     * 该变量是否允许通过 URL 引入文件
     */
    @JsonProperty("canUrlUpload")
    public Boolean canUrlUpload() {
      return canUrlUpload;
    }

    /**
     * 时间变量的选择粒度
     * Allowed values: "day", "hour", "minute", "second".
     */
    @JsonProperty("timeGranularity")
    public String timeGranularity() {
      return timeGranularity;
    }

    /**
     * 时间范围变量的起始时间
     */
    @JsonProperty("timeRangeStart")
    public String timeRangeStart() {
      return timeRangeStart;
    }

    /**
     * 时间范围变量的结束时间
     */
    @JsonProperty("timeRangeEnd")
    public String timeRangeEnd() {
      return timeRangeEnd;
    }

    /**
     * 知识库选择变量的可选知识库列表
     */
    @JsonProperty("datasetOptions")
    public List<WorkflowBuilderVariantAppChatConfigVariablesItemDatasetOptionsItem> datasetOptions() {
      return datasetOptions;
    }

    /**
     * 变量在编辑器中的自定义输入配置
     */
    @JsonProperty("customInputConfig")
    public WorkflowBuilderVariantAppChatConfigVariablesItemCustomInputConfig customInputConfig() {
      return customInputConfig;
    }

    /**
     * 变量输入组件类型
     * Allowed values: "input", "textarea", "numberInput", "select", "multipleSelect", "timePointSelect", "timeRangeSelect", "switch", "password", "file", "llmSelect", "datasetSelect", "custom", "internal".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 变量用途说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 选择类变量的可选项
     */
    @JsonProperty("list")
    public List<WorkflowBuilderVariantAppChatConfigVariablesItemListItem> list() {
      return list;
    }

    /**
     * 已废弃：旧版枚举变量选项
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("enums")
    public List<WorkflowBuilderVariantAppChatConfigVariablesItemEnumsItem> enums() {
      return enums;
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
   * 自动执行配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigAutoExecute {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("defaultPrompt")
    private String defaultPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigAutoExecute() {}

    /**
     * 是否在进入会话后自动触发应用执行
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 自动执行时注入的默认用户问题
     */
    @JsonProperty("defaultPrompt")
    public String defaultPrompt() {
      return defaultPrompt;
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
   * 问题引导配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigQuestionGuide {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("modelId")
    private String modelId;

    @Deprecated
    @JsonProperty("model")
    private String model;

    @JsonProperty("customPrompt")
    private String customPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigQuestionGuide() {}

    /**
     * 是否开启问题引导
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 生成问题引导时使用的模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 生成问题引导时使用的旧模型标识
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 生成问题引导时追加的自定义提示词
     */
    @JsonProperty("customPrompt")
    public String customPrompt() {
      return customPrompt;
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
   * 语音播报配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigTtsConfig {
    @JsonProperty("type")
    private String type;

    @JsonProperty("modelId")
    private String modelId;

    @Deprecated
    @JsonProperty("model")
    private String model;

    @JsonProperty("voice")
    private String voice;

    @JsonProperty("speed")
    private Double speed;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigTtsConfig() {}

    /**
     * 语音播报方式：关闭、浏览器播报或模型播报
     * Allowed values: "none", "web", "model".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 模型播报时使用的语音模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 模型播报时使用的语音模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 模型播报时使用的音色
     */
    @JsonProperty("voice")
    public String voice() {
      return voice;
    }

    /**
     * 语音播报速度
     */
    @JsonProperty("speed")
    public Double speed() {
      return speed;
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
   * 语音输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigWhisperConfig {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("autoSend")
    private Boolean autoSend;

    @JsonProperty("autoTTSResponse")
    private Boolean autoTtsResponse;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigWhisperConfig() {}

    /**
     * 是否开启语音输入识别
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 语音识别完成后是否自动发送问题
     */
    @JsonProperty("autoSend")
    public Boolean autoSend() {
      return autoSend;
    }

    /**
     * 语音输入后是否自动播报应用回复
     */
    @JsonProperty("autoTTSResponse")
    public Boolean autoTtsResponse() {
      return autoTtsResponse;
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
   * 定时触发配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigScheduledTriggerConfig {
    @JsonProperty("cronString")
    private String cronString;

    @JsonProperty("timezone")
    private String timezone;

    @JsonProperty("defaultPrompt")
    private String defaultPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigScheduledTriggerConfig() {}

    /**
     * 定时触发表达式
     */
    @JsonProperty("cronString")
    public String cronString() {
      return cronString;
    }

    /**
     * 定时触发使用的时区
     */
    @JsonProperty("timezone")
    public String timezone() {
      return timezone;
    }

    /**
     * 定时触发时注入的默认用户问题
     */
    @JsonProperty("defaultPrompt")
    public String defaultPrompt() {
      return defaultPrompt;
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
   * 对话输入引导配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigChatInputGuide {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("customUrl")
    private String customUrl;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigChatInputGuide() {}

    /**
     * 是否开启对话输入引导
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 自定义输入引导页面地址
     */
    @JsonProperty("customUrl")
    public String customUrl() {
      return customUrl;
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
   * 对话文件选择配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfigFileSelectConfig {
    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("canSelectFile")
    private Boolean canSelectFile;

    @JsonProperty("customPdfParse")
    private Boolean customPdfParse;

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

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigFileSelectConfig() {}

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
     * 是否使用自定义 PDF 解析配置
     */
    @JsonProperty("customPdfParse")
    public Boolean customPdfParse() {
      return customPdfParse;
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
  public static final class WorkflowBuilderVariantAppChatConfigEntryPointsItem {
    @JsonProperty("id")
    private String id;

    @JsonProperty("name")
    private String name;

    @JsonProperty("icon")
    private String icon;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfigEntryPointsItem() {}

    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("icon")
    public String icon() {
      return icon;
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
   * 聊天配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppChatConfig {
    @JsonProperty("welcomeText")
    private String welcomeText;

    @JsonProperty("welcomeConfig")
    private WorkflowBuilderVariantAppChatConfigWelcomeConfig welcomeConfig;

    @JsonProperty("variables")
    private List<WorkflowBuilderVariantAppChatConfigVariablesItem> variables;

    @JsonProperty("autoExecute")
    private WorkflowBuilderVariantAppChatConfigAutoExecute autoExecute;

    @JsonProperty("questionGuide")
    private WorkflowBuilderVariantAppChatConfigQuestionGuide questionGuide;

    @JsonProperty("ttsConfig")
    private WorkflowBuilderVariantAppChatConfigTtsConfig ttsConfig;

    @JsonProperty("whisperConfig")
    private WorkflowBuilderVariantAppChatConfigWhisperConfig whisperConfig;

    @JsonProperty("scheduledTriggerConfig")
    private WorkflowBuilderVariantAppChatConfigScheduledTriggerConfig scheduledTriggerConfig;

    @JsonProperty("chatInputGuide")
    private WorkflowBuilderVariantAppChatConfigChatInputGuide chatInputGuide;

    @JsonProperty("fileSelectConfig")
    private WorkflowBuilderVariantAppChatConfigFileSelectConfig fileSelectConfig;

    @JsonProperty("entryPoints")
    private List<WorkflowBuilderVariantAppChatConfigEntryPointsItem> entryPoints;

    @JsonProperty("instruction")
    private String instruction;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppChatConfig() {}

    /**
     * 新会话开始时展示给用户的欢迎语
     */
    @JsonProperty("welcomeText")
    public String welcomeText() {
      return welcomeText;
    }

    /**
     * 开场白配置
     */
    @JsonProperty("welcomeConfig")
    public WorkflowBuilderVariantAppChatConfigWelcomeConfig welcomeConfig() {
      return welcomeConfig;
    }

    /**
     * 应用启动对话前需要用户填写的变量列表
     */
    @JsonProperty("variables")
    public List<WorkflowBuilderVariantAppChatConfigVariablesItem> variables() {
      return variables;
    }

    /**
     * 自动执行配置
     */
    @JsonProperty("autoExecute")
    public WorkflowBuilderVariantAppChatConfigAutoExecute autoExecute() {
      return autoExecute;
    }

    /**
     * 问题引导配置
     */
    @JsonProperty("questionGuide")
    public WorkflowBuilderVariantAppChatConfigQuestionGuide questionGuide() {
      return questionGuide;
    }

    /**
     * 语音播报配置
     */
    @JsonProperty("ttsConfig")
    public WorkflowBuilderVariantAppChatConfigTtsConfig ttsConfig() {
      return ttsConfig;
    }

    /**
     * 语音输入配置
     */
    @JsonProperty("whisperConfig")
    public WorkflowBuilderVariantAppChatConfigWhisperConfig whisperConfig() {
      return whisperConfig;
    }

    /**
     * 定时触发配置
     */
    @JsonProperty("scheduledTriggerConfig")
    public WorkflowBuilderVariantAppChatConfigScheduledTriggerConfig scheduledTriggerConfig() {
      return scheduledTriggerConfig;
    }

    /**
     * 对话输入引导配置
     */
    @JsonProperty("chatInputGuide")
    public WorkflowBuilderVariantAppChatConfigChatInputGuide chatInputGuide() {
      return chatInputGuide;
    }

    /**
     * 对话文件选择配置
     */
    @JsonProperty("fileSelectConfig")
    public WorkflowBuilderVariantAppChatConfigFileSelectConfig fileSelectConfig() {
      return fileSelectConfig;
    }

    /**
     * 应用对话页的功能入口列表
     */
    @JsonProperty("entryPoints")
    public List<WorkflowBuilderVariantAppChatConfigEntryPointsItem> entryPoints() {
      return entryPoints;
    }

    /**
     * 应用对话页展示给用户的使用说明
     */
    @JsonProperty("instruction")
    public String instruction() {
      return instruction;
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
  public static final class WorkflowBuilderVariantAppPluginInputsItemMarkListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private Double value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemMarkListItem() {}

    /**
     * 刻度展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 刻度值
     */
    @JsonProperty("value")
    public Double value() {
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
  public static final class WorkflowBuilderVariantAppPluginInputsItemDatasetOptionsItemVectorModel {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemDatasetOptionsItemVectorModel() {}

    /**
     * 知识库绑定的向量模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 知识库使用的向量模型（兼容历史数据）
     */
    @JsonProperty("model")
    public String model() {
      return model;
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
  public static final class WorkflowBuilderVariantAppPluginInputsItemDatasetOptionsItem {
    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("name")
    private String name;

    @JsonProperty("vectorModel")
    private WorkflowBuilderVariantAppPluginInputsItemDatasetOptionsItemVectorModel vectorModel;

    @JsonProperty("error")
    private String error;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemDatasetOptionsItem() {}

    /**
     * 可选知识库 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 可选知识库头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 可选知识库名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("vectorModel")
    public WorkflowBuilderVariantAppPluginInputsItemDatasetOptionsItemVectorModel vectorModel() {
      return vectorModel;
    }

    @JsonProperty("error")
    public String error() {
      return error;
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
   * 变量在编辑器中的自定义输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItemCustomInputConfig {
    @JsonProperty("selectValueTypeList")
    private List<String> selectValueTypeList;

    @JsonProperty("showDefaultValue")
    private Boolean showDefaultValue;

    @JsonProperty("showDescription")
    private Boolean showDescription;

    @JsonProperty("hideBottomDivider")
    private Boolean hideBottomDivider;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemCustomInputConfig() {}

    /**
     * 自定义输入允许选择的数据类型列表
     */
    @JsonProperty("selectValueTypeList")
    public List<String> selectValueTypeList() {
      return selectValueTypeList;
    }

    /**
     * 是否在编辑器中展示默认值配置
     */
    @JsonProperty("showDefaultValue")
    public Boolean showDefaultValue() {
      return showDefaultValue;
    }

    /**
     * 是否在编辑器中展示字段说明配置
     */
    @JsonProperty("showDescription")
    public Boolean showDescription() {
      return showDescription;
    }

    /**
     * 是否隐藏变量编辑区域底部分割线
     */
    @JsonProperty("hideBottomDivider")
    public Boolean hideBottomDivider() {
      return hideBottomDivider;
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
   * WorkflowBuilderVariantAppPluginInputsItemInputListItemValue Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant1 {
    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant1() {}

    /**
     * 密钥明文值；服务端保存时会加密为 secret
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
   * WorkflowBuilderVariantAppPluginInputsItemInputListItemValue Variant2 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant2 {
    @JsonProperty("secret")
    private String secret;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant2() {}

    /**
     * 已加密或脱敏后的密钥值
     */
    @JsonProperty("secret")
    public String secret() {
      return secret;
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
   * 工作流变量引用，运行时解析后按目标类型校验。请求头必须为字符串，系统工具参数必须为标量；引用数组仅保留结构兼容，不放宽目标类型要求。
   */
  public static final class WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3Ref {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3Ref(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3Ref fromJson(JsonNode rawJson) {
      return new WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3Ref(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<List<Object>>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<List<Object>>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<List<Object>> list() {
      return asList().orElse(null);
    }
  }

  /**
   * WorkflowBuilderVariantAppPluginInputsItemInputListItemValue Variant3 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3 {
    @JsonProperty("ref")
    private WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3Ref ref;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3() {}

    /**
     * 工作流变量引用，运行时解析后按目标类型校验。请求头必须为字符串，系统工具参数必须为标量；引用数组仅保留结构兼容，不放宽目标类型要求。
     */
    @JsonProperty("ref")
    public WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3Ref ref() {
      return ref;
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

  public static final class WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4Value {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4Value(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4Value fromJson(JsonNode rawJson) {
      return new WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4Value(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isNumber() {
      return rawJson != null && rawJson.isNumber();
    }

    public Optional<Double> asNumber() {
      return isNumber() ? Optional.of(rawJson.asDouble()) : Optional.empty();
    }

    public boolean isBoolean() {
      return rawJson != null && rawJson.isBoolean();
    }

    public Optional<Boolean> asBoolean() {
      return isBoolean() ? Optional.of(rawJson.asBoolean()) : Optional.empty();
    }
  }

  /**
   * WorkflowBuilderVariantAppPluginInputsItemInputListItemValue Variant4 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4 {
    @JsonProperty("value")
    private WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4Value value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4() {}

    @JsonProperty("value")
    public WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4Value value() {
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
   * 输入配置默认值或密钥值
   */
  public static final class WorkflowBuilderVariantAppPluginInputsItemInputListItemValue {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public WorkflowBuilderVariantAppPluginInputsItemInputListItemValue(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static WorkflowBuilderVariantAppPluginInputsItemInputListItemValue fromJson(JsonNode rawJson) {
      return new WorkflowBuilderVariantAppPluginInputsItemInputListItemValue(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("value") && rawJson.path("value").isTextual();
    }

    public Optional<WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject() && rawJson.has("secret");
    }

    public Optional<WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant3() {
      return rawJson != null && rawJson.isObject() && rawJson.has("ref");
    }

    public Optional<WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3> asVariant3() {
      if (!isVariant3()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant3.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant4() {
      return rawJson != null && rawJson.isObject() && rawJson.has("value") && (rawJson.path("value").isNumber() || rawJson.path("value").isBoolean());
    }

    public Optional<WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4> asVariant4() {
      if (!isVariant4()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, WorkflowBuilderVariantAppPluginInputsItemInputListItemValueVariant4.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItemInputListItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemInputListItemListItem() {}

    /**
     * 配置项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 配置项实际值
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItemInputListItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("description")
    private String description;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("inputType")
    private String inputType;

    @JsonProperty("value")
    private WorkflowBuilderVariantAppPluginInputsItemInputListItemValue value;

    @JsonProperty("list")
    private List<WorkflowBuilderVariantAppPluginInputsItemInputListItemListItem> list;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemInputListItem() {}

    /**
     * 输入配置键名
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 输入配置展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 输入配置说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 输入配置占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 该输入配置是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 输入配置渲染组件类型
     * Allowed values: "input", "numberInput", "secret", "switch", "select".
     */
    @JsonProperty("inputType")
    public String inputType() {
      return inputType;
    }

    /**
     * 输入配置默认值或密钥值
     */
    @JsonProperty("value")
    public WorkflowBuilderVariantAppPluginInputsItemInputListItemValue value() {
      return value;
    }

    /**
     * 选择类输入配置的可选项
     */
    @JsonProperty("list")
    public List<WorkflowBuilderVariantAppPluginInputsItemInputListItemListItem> list() {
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
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    @JsonProperty("icon")
    private String icon;

    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemListItem() {}

    /**
     * 变量选项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量选项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 变量选项图标
     */
    @JsonProperty("icon")
    public String icon() {
      return icon;
    }

    /**
     * 变量选项说明
     */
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItemEnumsItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("label")
    private String label;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItemEnumsItem() {}

    /**
     * 枚举项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 枚举项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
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
   * 工作流节点输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantAppPluginInputsItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("valueType")
    private String valueType;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("defaultValue")
    private Object defaultValue;

    @JsonProperty("referencePlaceholder")
    private String referencePlaceholder;

    @JsonProperty("isRichText")
    private Boolean isRichText;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("maxLength")
    private Long maxLength;

    @JsonProperty("minLength")
    private Long minLength;

    @JsonProperty("markList")
    private List<WorkflowBuilderVariantAppPluginInputsItemMarkListItem> markList;

    @JsonProperty("step")
    private Double step;

    @JsonProperty("max")
    private Double max;

    @JsonProperty("min")
    private Double min;

    @JsonProperty("precision")
    private Double precision;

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

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("timeGranularity")
    private String timeGranularity;

    @JsonProperty("timeRangeStart")
    private String timeRangeStart;

    @JsonProperty("timeRangeEnd")
    private String timeRangeEnd;

    @JsonProperty("datasetOptions")
    private List<WorkflowBuilderVariantAppPluginInputsItemDatasetOptionsItem> datasetOptions;

    @JsonProperty("customInputConfig")
    private WorkflowBuilderVariantAppPluginInputsItemCustomInputConfig customInputConfig;

    @JsonProperty("selectedType")
    private String selectedType;

    @JsonProperty("renderTypeList")
    private List<String> renderTypeList;

    @JsonProperty("valueDesc")
    private String valueDesc;

    @JsonProperty("value")
    private Object value;

    @JsonProperty("debugLabel")
    private String debugLabel;

    @JsonProperty("description")
    private String description;

    @JsonProperty("toolDescription")
    private String toolDescription;

    @JsonProperty("defaultToAgentGenerated")
    private Boolean defaultToAgentGenerated;

    @JsonProperty("canAgentGenerated")
    private Boolean canAgentGenerated;

    @JsonProperty("customJsonSchema")
    private Map<String, Object> customJsonSchema;

    @JsonProperty("enum")
    private String enum_;

    @JsonProperty("inputList")
    private List<WorkflowBuilderVariantAppPluginInputsItemInputListItem> inputList;

    @JsonProperty("canEdit")
    private Boolean canEdit;

    @JsonProperty("isPro")
    private Boolean isPro;

    @JsonProperty("isToolOutput")
    private Boolean isToolOutput;

    @JsonProperty("deprecated")
    private Boolean deprecated;

    @JsonProperty("list")
    private List<WorkflowBuilderVariantAppPluginInputsItemListItem> list;

    @Deprecated
    @JsonProperty("enums")
    private List<WorkflowBuilderVariantAppPluginInputsItemEnumsItem> enums;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantAppPluginInputsItem() {}

    /**
     * 变量键名，用于在提示词或工作流中引用该输入
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 变量展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量值的数据类型
     * Allowed values: "string", "number", "boolean", "object", "arrayString", "arrayNumber", "arrayBoolean", "arrayObject", "arrayAny", "any", "chatHistory", "datasetQuote", "dynamic", "selectDataset", "selectApp".
     */
    @JsonProperty("valueType")
    public String valueType() {
      return valueType;
    }

    /**
     * 该变量是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 变量默认值
     */
    @JsonProperty("defaultValue")
    public Object defaultValue() {
      return defaultValue;
    }

    /**
     * 引用变量时展示的占位提示
     */
    @JsonProperty("referencePlaceholder")
    public String referencePlaceholder() {
      return referencePlaceholder;
    }

    /**
     * 是否使用富文本编辑器输入
     */
    @JsonProperty("isRichText")
    public Boolean isRichText() {
      return isRichText;
    }

    /**
     * 变量输入框占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 文本变量最大输入长度
     */
    @JsonProperty("maxLength")
    public Long maxLength() {
      return maxLength;
    }

    /**
     * 文本变量最小输入长度
     */
    @JsonProperty("minLength")
    public Long minLength() {
      return minLength;
    }

    /**
     * 数值滑块变量的刻度配置
     */
    @JsonProperty("markList")
    public List<WorkflowBuilderVariantAppPluginInputsItemMarkListItem> markList() {
      return markList;
    }

    /**
     * 数值变量步进值
     */
    @JsonProperty("step")
    public Double step() {
      return step;
    }

    /**
     * 数值变量最大值
     */
    @JsonProperty("max")
    public Double max() {
      return max;
    }

    /**
     * 数值变量最小值
     */
    @JsonProperty("min")
    public Double min() {
      return min;
    }

    /**
     * 数值变量小数精度
     */
    @JsonProperty("precision")
    public Double precision() {
      return precision;
    }

    /**
     * 该变量是否允许选择普通文件
     */
    @JsonProperty("canSelectFile")
    public Boolean canSelectFile() {
      return canSelectFile;
    }

    /**
     * 该变量是否允许选择图片
     */
    @JsonProperty("canSelectImg")
    public Boolean canSelectImg() {
      return canSelectImg;
    }

    /**
     * 该变量是否允许选择视频
     */
    @JsonProperty("canSelectVideo")
    public Boolean canSelectVideo() {
      return canSelectVideo;
    }

    /**
     * 该变量是否允许选择音频
     */
    @JsonProperty("canSelectAudio")
    public Boolean canSelectAudio() {
      return canSelectAudio;
    }

    /**
     * 该变量是否允许选择自定义扩展名文件
     */
    @JsonProperty("canSelectCustomFileExtension")
    public Boolean canSelectCustomFileExtension() {
      return canSelectCustomFileExtension;
    }

    /**
     * 该变量允许选择的自定义文件扩展名列表
     */
    @JsonProperty("customFileExtensionList")
    public List<String> customFileExtensionList() {
      return customFileExtensionList;
    }

    /**
     * 该变量是否允许从本地上传文件
     */
    @JsonProperty("canLocalUpload")
    public Boolean canLocalUpload() {
      return canLocalUpload;
    }

    /**
     * 该变量是否允许通过 URL 引入文件
     */
    @JsonProperty("canUrlUpload")
    public Boolean canUrlUpload() {
      return canUrlUpload;
    }

    /**
     * 该变量允许选择的最大文件数量
     */
    @JsonProperty("maxFiles")
    public Long maxFiles() {
      return maxFiles;
    }

    /**
     * 时间变量的选择粒度
     * Allowed values: "day", "hour", "minute", "second".
     */
    @JsonProperty("timeGranularity")
    public String timeGranularity() {
      return timeGranularity;
    }

    /**
     * 时间范围变量的起始时间
     */
    @JsonProperty("timeRangeStart")
    public String timeRangeStart() {
      return timeRangeStart;
    }

    /**
     * 时间范围变量的结束时间
     */
    @JsonProperty("timeRangeEnd")
    public String timeRangeEnd() {
      return timeRangeEnd;
    }

    /**
     * 知识库选择变量的可选知识库列表
     */
    @JsonProperty("datasetOptions")
    public List<WorkflowBuilderVariantAppPluginInputsItemDatasetOptionsItem> datasetOptions() {
      return datasetOptions;
    }

    /**
     * 变量在编辑器中的自定义输入配置
     */
    @JsonProperty("customInputConfig")
    public WorkflowBuilderVariantAppPluginInputsItemCustomInputConfig customInputConfig() {
      return customInputConfig;
    }

    /**
     * 多类型输入当前选中的渲染组件类型
     * Allowed values: "reference", "input", "textarea", "numberInput", "switch", "select", "multipleSelect", "JSONEditor", "addInputParam", "customVariable", "selectApp", "selectLLMModel", "settingLLMModel", "selectDataset", "selectDatasetParamsModal", "settingDatasetQuotePrompt", "hidden", "custom", "selectSkill", "selectTool", "fileSelect", "timePointSelect", "timeRangeSelect", "password", "datasetTagFilter", "off", "agentGenerated".
     */
    @JsonProperty("selectedType")
    public String selectedType() {
      return selectedType;
    }

    /**
     * 该输入在编辑器中允许使用的渲染组件类型
     */
    @JsonProperty("renderTypeList")
    public List<String> renderTypeList() {
      return renderTypeList;
    }

    /**
     * 输入值说明，通常用于展示引用值含义
     */
    @JsonProperty("valueDesc")
    public String valueDesc() {
      return valueDesc;
    }

    /**
     * 节点输入当前值
     */
    @JsonProperty("value")
    public Object value() {
      return value;
    }

    /**
     * 调试模式下展示的输入名称
     */
    @JsonProperty("debugLabel")
    public String debugLabel() {
      return debugLabel;
    }

    /**
     * 节点输入说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 作为工具调用参数时的语义说明
     */
    @JsonProperty("toolDescription")
    public String toolDescription() {
      return toolDescription;
    }

    /**
     * 工具输入缺少保存选择时，是否默认由 Agent 生成
     */
    @JsonProperty("defaultToAgentGenerated")
    public Boolean defaultToAgentGenerated() {
      return defaultToAgentGenerated;
    }

    /**
     * 该输入是否允许由 Agent 生成；未设置时按输入组件类型判断
     */
    @JsonProperty("canAgentGenerated")
    public Boolean canAgentGenerated() {
      return canAgentGenerated;
    }

    /**
     * 工具参数自定义 JSON Schema 的 property 定义
     */
    @JsonProperty("customJsonSchema")
    public Map<String, Object> customJsonSchema() {
      return customJsonSchema;
    }

    /**
     * 已废弃：旧版枚举配置
     */
    @JsonProperty("enum")
    public String enum_() {
      return enum_;
    }

    /**
     * 系统输入配置项列表
     */
    @JsonProperty("inputList")
    public List<WorkflowBuilderVariantAppPluginInputsItemInputListItem> inputList() {
      return inputList;
    }

    /**
     * 该输入是否允许在编辑器中修改
     */
    @JsonProperty("canEdit")
    public Boolean canEdit() {
      return canEdit;
    }

    /**
     * 该输入是否为商业版能力
     */
    @JsonProperty("isPro")
    public Boolean isPro() {
      return isPro;
    }

    /**
     * 该输入是否来自工具输出
     */
    @JsonProperty("isToolOutput")
    public Boolean isToolOutput() {
      return isToolOutput;
    }

    /**
     * 该输入是否已废弃
     */
    @JsonProperty("deprecated")
    public Boolean deprecated() {
      return deprecated;
    }

    /**
     * 选择类变量的可选项
     */
    @JsonProperty("list")
    public List<WorkflowBuilderVariantAppPluginInputsItemListItem> list() {
      return list;
    }

    /**
     * 已废弃：旧版枚举变量选项
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("enums")
    public List<WorkflowBuilderVariantAppPluginInputsItemEnumsItem> enums() {
      return enums;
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
   * 应用配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariantApp {
    @JsonProperty("chatConfig")
    private WorkflowBuilderVariantAppChatConfig chatConfig;

    @JsonProperty("chatModels")
    private List<String> chatModels;

    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("intro")
    private String intro;

    @JsonProperty("canUse")
    private Boolean canUse;

    @JsonProperty("type")
    private String type;

    @JsonProperty("pluginInputs")
    private List<WorkflowBuilderVariantAppPluginInputsItem> pluginInputs;

    @JsonProperty("useAgentSandbox")
    private Boolean useAgentSandbox;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariantApp() {}

    /**
     * 聊天配置
     */
    @JsonProperty("chatConfig")
    public WorkflowBuilderVariantAppChatConfig chatConfig() {
      return chatConfig;
    }

    /**
     * 聊天模型
     */
    @JsonProperty("chatModels")
    public List<String> chatModels() {
      return chatModels;
    }

    /**
     * 应用名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 应用头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 应用简介
     */
    @JsonProperty("intro")
    public String intro() {
      return intro;
    }

    /**
     * 是否可用
     */
    @JsonProperty("canUse")
    public Boolean canUse() {
      return canUse;
    }

    /**
     * 应用类型
     * Allowed values: "folder", "toolFolder", "simple", "chatAgent", "advanced", "plugin", "toolSet", "httpToolSet", "hidden", "tool", "httpPlugin".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 插件输入
     */
    @JsonProperty("pluginInputs")
    public List<WorkflowBuilderVariantAppPluginInputsItem> pluginInputs() {
      return pluginInputs;
    }

    /**
     * 是否使用虚拟机
     */
    @JsonProperty("useAgentSandbox")
    public Boolean useAgentSandbox() {
      return useAgentSandbox;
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
   * ChatInitRes WorkflowBuilder variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class WorkflowBuilderVariant {
    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("userAvatar")
    private String userAvatar;

    @JsonProperty("title")
    private String title;

    @JsonProperty("variables")
    private Map<String, Object> variables;

    @JsonProperty("chatGenerateStatus")
    private Long chatGenerateStatus;

    @JsonProperty("hasBeenRead")
    private Boolean hasBeenRead;

    @JsonProperty("activeInterrupts")
    private List<WorkflowBuilderVariantActiveInterruptsItem> activeInterrupts;

    @JsonProperty("app")
    private WorkflowBuilderVariantApp app;

    @JsonProperty("appId")
    private String appId;

    @JsonProperty("sourceType")
    private String sourceType;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private WorkflowBuilderVariant() {}

    /**
     * 会话ID
     */
    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    /**
     * 用户头像
     */
    @JsonProperty("userAvatar")
    public String userAvatar() {
      return userAvatar;
    }

    /**
     * 对话标题
     */
    @JsonProperty("title")
    public String title() {
      return title;
    }

    /**
     * 全局变量值
     */
    @JsonProperty("variables")
    public Map<String, Object> variables() {
      return variables;
    }

    /**
     * 由 Redis 生成租约计算的运行状态：0=generating（生成中），1=done（空闲）
     * Allowed values: 0, 1.
     */
    @JsonProperty("chatGenerateStatus")
    public Long chatGenerateStatus() {
      return chatGenerateStatus;
    }

    /**
     * 是否已读
     */
    @JsonProperty("hasBeenRead")
    public Boolean hasBeenRead() {
      return hasBeenRead;
    }

    /**
     * 当前会话待处理的活跃交互卡片列表（由服务端断点与运行态权威投影）
     */
    @JsonProperty("activeInterrupts")
    public List<WorkflowBuilderVariantActiveInterruptsItem> activeInterrupts() {
      return activeInterrupts;
    }

    /**
     * 应用配置
     */
    @JsonProperty("app")
    public WorkflowBuilderVariantApp app() {
      return app;
    }

    /**
     * 应用 ID，仅工作流辅助生成会话返回
     */
    @JsonProperty("appId")
    public String appId() {
      return appId;
    }

    /**
     * 工作流辅助生成会话资源类型
     * Fixed value: "workflowBuilder".
     */
    @JsonProperty("sourceType")
    public String sourceType() {
      return sourceType;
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
  public static final class ChatAgentHelperVariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem() {}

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
  public static final class ChatAgentHelperVariantActiveInterruptsItemUserSelectParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("userSelectOptions")
    private List<ChatAgentHelperVariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem> userSelectOptions;

    @JsonProperty("userSelectedVal")
    private String userSelectedVal;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemUserSelectParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("userSelectOptions")
    public List<ChatAgentHelperVariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem> userSelectOptions() {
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
   * ChatAgentHelperVariantActiveInterruptsItem UserSelect variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantActiveInterruptsItemUserSelect {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatAgentHelperVariantActiveInterruptsItemUserSelectParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemUserSelect() {}

    /**
     * Fixed value: "userSelect".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatAgentHelperVariantActiveInterruptsItemUserSelectParams params() {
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
  public static final class ChatAgentHelperVariantActiveInterruptsItemUserInputParamsInputFormItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemUserInputParamsInputFormItemListItem() {}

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
  public static final class ChatAgentHelperVariantActiveInterruptsItemUserInputParamsInputFormItem {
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
    private List<ChatAgentHelperVariantActiveInterruptsItemUserInputParamsInputFormItemListItem> list;

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemUserInputParamsInputFormItem() {}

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
    public List<ChatAgentHelperVariantActiveInterruptsItemUserInputParamsInputFormItemListItem> list() {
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
  public static final class ChatAgentHelperVariantActiveInterruptsItemUserInputParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("inputForm")
    private List<ChatAgentHelperVariantActiveInterruptsItemUserInputParamsInputFormItem> inputForm;

    @Deprecated
    @JsonProperty("submitted")
    private Boolean submitted;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemUserInputParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("inputForm")
    public List<ChatAgentHelperVariantActiveInterruptsItemUserInputParamsInputFormItem> inputForm() {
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
   * ChatAgentHelperVariantActiveInterruptsItem UserInput variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantActiveInterruptsItemUserInput {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatAgentHelperVariantActiveInterruptsItemUserInputParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemUserInput() {}

    /**
     * Fixed value: "userInput".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatAgentHelperVariantActiveInterruptsItemUserInputParams params() {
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
  public static final class ChatAgentHelperVariantActiveInterruptsItemPaymentPauseParams {
    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemPaymentPauseParams() {}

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
   * ChatAgentHelperVariantActiveInterruptsItem PaymentPause variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantActiveInterruptsItemPaymentPause {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatAgentHelperVariantActiveInterruptsItemPaymentPauseParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemPaymentPause() {}

    /**
     * Fixed value: "paymentPause".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatAgentHelperVariantActiveInterruptsItemPaymentPauseParams params() {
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
  public static final class ChatAgentHelperVariantActiveInterruptsItemAgentAskParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemAgentAskParams() {}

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
   * ChatAgentHelperVariantActiveInterruptsItem AgentAsk variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantActiveInterruptsItemAgentAsk {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatAgentHelperVariantActiveInterruptsItemAgentAskParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemAgentAsk() {}

    /**
     * Fixed value: "agentAsk".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatAgentHelperVariantActiveInterruptsItemAgentAskParams params() {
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
  public static final class ChatAgentHelperVariantActiveInterruptsItemWorkflowBuilderPreviewParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemWorkflowBuilderPreviewParams() {}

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
   * ChatAgentHelperVariantActiveInterruptsItem WorkflowBuilderPreview variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantActiveInterruptsItemWorkflowBuilderPreview {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private ChatAgentHelperVariantActiveInterruptsItemWorkflowBuilderPreviewParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantActiveInterruptsItemWorkflowBuilderPreview() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public ChatAgentHelperVariantActiveInterruptsItemWorkflowBuilderPreviewParams params() {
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

  public static final class ChatAgentHelperVariantActiveInterruptsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatAgentHelperVariantActiveInterruptsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatAgentHelperVariantActiveInterruptsItem fromJson(JsonNode rawJson) {
      return new ChatAgentHelperVariantActiveInterruptsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isUserSelect() {
      return rawJson != null && rawJson.isObject() && "userSelect".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatAgentHelperVariantActiveInterruptsItemUserSelect> asUserSelect() {
      if (!isUserSelect()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariantActiveInterruptsItemUserSelect.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isUserInput() {
      return rawJson != null && rawJson.isObject() && "userInput".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatAgentHelperVariantActiveInterruptsItemUserInput> asUserInput() {
      if (!isUserInput()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariantActiveInterruptsItemUserInput.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isPaymentPause() {
      return rawJson != null && rawJson.isObject() && "paymentPause".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatAgentHelperVariantActiveInterruptsItemPaymentPause> asPaymentPause() {
      if (!isPaymentPause()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariantActiveInterruptsItemPaymentPause.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isAgentAsk() {
      return rawJson != null && rawJson.isObject() && "agentAsk".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatAgentHelperVariantActiveInterruptsItemAgentAsk> asAgentAsk() {
      if (!isAgentAsk()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariantActiveInterruptsItemAgentAsk.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreview() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText(""));
    }

    public Optional<ChatAgentHelperVariantActiveInterruptsItemWorkflowBuilderPreview> asWorkflowBuilderPreview() {
      if (!isWorkflowBuilderPreview()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariantActiveInterruptsItemWorkflowBuilderPreview.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 开场白配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigWelcomeConfig {
    @JsonProperty("welcomeText")
    private String welcomeText;

    @JsonProperty("welcomeQuestions")
    private List<String> welcomeQuestions;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigWelcomeConfig() {}

    /**
     * 新会话开始时展示给用户的欢迎语
     */
    @JsonProperty("welcomeText")
    public String welcomeText() {
      return welcomeText;
    }

    /**
     * 开场白下方展示的预设问题列表
     */
    @JsonProperty("welcomeQuestions")
    public List<String> welcomeQuestions() {
      return welcomeQuestions;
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
  public static final class ChatAgentHelperVariantAppChatConfigVariablesItemMarkListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private Double value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigVariablesItemMarkListItem() {}

    /**
     * 刻度展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 刻度值
     */
    @JsonProperty("value")
    public Double value() {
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
  public static final class ChatAgentHelperVariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel() {}

    /**
     * 知识库绑定的向量模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 知识库使用的向量模型（兼容历史数据）
     */
    @JsonProperty("model")
    public String model() {
      return model;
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
  public static final class ChatAgentHelperVariantAppChatConfigVariablesItemDatasetOptionsItem {
    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("name")
    private String name;

    @JsonProperty("vectorModel")
    private ChatAgentHelperVariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel vectorModel;

    @JsonProperty("error")
    private String error;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigVariablesItemDatasetOptionsItem() {}

    /**
     * 可选知识库 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 可选知识库头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 可选知识库名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("vectorModel")
    public ChatAgentHelperVariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel vectorModel() {
      return vectorModel;
    }

    @JsonProperty("error")
    public String error() {
      return error;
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
   * 变量在编辑器中的自定义输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigVariablesItemCustomInputConfig {
    @JsonProperty("selectValueTypeList")
    private List<String> selectValueTypeList;

    @JsonProperty("showDefaultValue")
    private Boolean showDefaultValue;

    @JsonProperty("showDescription")
    private Boolean showDescription;

    @JsonProperty("hideBottomDivider")
    private Boolean hideBottomDivider;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigVariablesItemCustomInputConfig() {}

    /**
     * 自定义输入允许选择的数据类型列表
     */
    @JsonProperty("selectValueTypeList")
    public List<String> selectValueTypeList() {
      return selectValueTypeList;
    }

    /**
     * 是否在编辑器中展示默认值配置
     */
    @JsonProperty("showDefaultValue")
    public Boolean showDefaultValue() {
      return showDefaultValue;
    }

    /**
     * 是否在编辑器中展示字段说明配置
     */
    @JsonProperty("showDescription")
    public Boolean showDescription() {
      return showDescription;
    }

    /**
     * 是否隐藏变量编辑区域底部分割线
     */
    @JsonProperty("hideBottomDivider")
    public Boolean hideBottomDivider() {
      return hideBottomDivider;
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
  public static final class ChatAgentHelperVariantAppChatConfigVariablesItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    @JsonProperty("icon")
    private String icon;

    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigVariablesItemListItem() {}

    /**
     * 变量选项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量选项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 变量选项图标
     */
    @JsonProperty("icon")
    public String icon() {
      return icon;
    }

    /**
     * 变量选项说明
     */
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigVariablesItemEnumsItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("label")
    private String label;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigVariablesItemEnumsItem() {}

    /**
     * 枚举项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 枚举项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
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
   * 应用对话变量配置项
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigVariablesItem {
    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("canSelectFile")
    private Boolean canSelectFile;

    @JsonProperty("customPdfParse")
    private Boolean customPdfParse;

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

    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("valueType")
    private String valueType;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("defaultValue")
    private Object defaultValue;

    @JsonProperty("referencePlaceholder")
    private String referencePlaceholder;

    @JsonProperty("isRichText")
    private Boolean isRichText;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("maxLength")
    private Long maxLength;

    @JsonProperty("minLength")
    private Long minLength;

    @JsonProperty("markList")
    private List<ChatAgentHelperVariantAppChatConfigVariablesItemMarkListItem> markList;

    @JsonProperty("step")
    private Double step;

    @JsonProperty("max")
    private Double max;

    @JsonProperty("min")
    private Double min;

    @JsonProperty("precision")
    private Double precision;

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    @JsonProperty("timeGranularity")
    private String timeGranularity;

    @JsonProperty("timeRangeStart")
    private String timeRangeStart;

    @JsonProperty("timeRangeEnd")
    private String timeRangeEnd;

    @JsonProperty("datasetOptions")
    private List<ChatAgentHelperVariantAppChatConfigVariablesItemDatasetOptionsItem> datasetOptions;

    @JsonProperty("customInputConfig")
    private ChatAgentHelperVariantAppChatConfigVariablesItemCustomInputConfig customInputConfig;

    @JsonProperty("type")
    private String type;

    @JsonProperty("description")
    private String description;

    @JsonProperty("list")
    private List<ChatAgentHelperVariantAppChatConfigVariablesItemListItem> list;

    @Deprecated
    @JsonProperty("enums")
    private List<ChatAgentHelperVariantAppChatConfigVariablesItemEnumsItem> enums;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigVariablesItem() {}

    /**
     * 该变量允许选择的最大文件数量
     */
    @JsonProperty("maxFiles")
    public Long maxFiles() {
      return maxFiles;
    }

    /**
     * 该变量是否允许选择普通文件
     */
    @JsonProperty("canSelectFile")
    public Boolean canSelectFile() {
      return canSelectFile;
    }

    /**
     * 是否使用自定义 PDF 解析配置
     */
    @JsonProperty("customPdfParse")
    public Boolean customPdfParse() {
      return customPdfParse;
    }

    /**
     * 该变量是否允许选择图片
     */
    @JsonProperty("canSelectImg")
    public Boolean canSelectImg() {
      return canSelectImg;
    }

    /**
     * 该变量是否允许选择视频
     */
    @JsonProperty("canSelectVideo")
    public Boolean canSelectVideo() {
      return canSelectVideo;
    }

    /**
     * 该变量是否允许选择音频
     */
    @JsonProperty("canSelectAudio")
    public Boolean canSelectAudio() {
      return canSelectAudio;
    }

    /**
     * 该变量是否允许选择自定义扩展名文件
     */
    @JsonProperty("canSelectCustomFileExtension")
    public Boolean canSelectCustomFileExtension() {
      return canSelectCustomFileExtension;
    }

    /**
     * 该变量允许选择的自定义文件扩展名列表
     */
    @JsonProperty("customFileExtensionList")
    public List<String> customFileExtensionList() {
      return customFileExtensionList;
    }

    /**
     * 变量键名，用于在提示词或工作流中引用该输入
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 变量展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量值的数据类型
     * Allowed values: "string", "number", "boolean", "object", "arrayString", "arrayNumber", "arrayBoolean", "arrayObject", "arrayAny", "any", "chatHistory", "datasetQuote", "dynamic", "selectDataset", "selectApp".
     */
    @JsonProperty("valueType")
    public String valueType() {
      return valueType;
    }

    /**
     * 该变量是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 变量默认值
     */
    @JsonProperty("defaultValue")
    public Object defaultValue() {
      return defaultValue;
    }

    /**
     * 引用变量时展示的占位提示
     */
    @JsonProperty("referencePlaceholder")
    public String referencePlaceholder() {
      return referencePlaceholder;
    }

    /**
     * 是否使用富文本编辑器输入
     */
    @JsonProperty("isRichText")
    public Boolean isRichText() {
      return isRichText;
    }

    /**
     * 变量输入框占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 文本变量最大输入长度
     */
    @JsonProperty("maxLength")
    public Long maxLength() {
      return maxLength;
    }

    /**
     * 文本变量最小输入长度
     */
    @JsonProperty("minLength")
    public Long minLength() {
      return minLength;
    }

    /**
     * 数值滑块变量的刻度配置
     */
    @JsonProperty("markList")
    public List<ChatAgentHelperVariantAppChatConfigVariablesItemMarkListItem> markList() {
      return markList;
    }

    /**
     * 数值变量步进值
     */
    @JsonProperty("step")
    public Double step() {
      return step;
    }

    /**
     * 数值变量最大值
     */
    @JsonProperty("max")
    public Double max() {
      return max;
    }

    /**
     * 数值变量最小值
     */
    @JsonProperty("min")
    public Double min() {
      return min;
    }

    /**
     * 数值变量小数精度
     */
    @JsonProperty("precision")
    public Double precision() {
      return precision;
    }

    /**
     * 该变量是否允许从本地上传文件
     */
    @JsonProperty("canLocalUpload")
    public Boolean canLocalUpload() {
      return canLocalUpload;
    }

    /**
     * 该变量是否允许通过 URL 引入文件
     */
    @JsonProperty("canUrlUpload")
    public Boolean canUrlUpload() {
      return canUrlUpload;
    }

    /**
     * 时间变量的选择粒度
     * Allowed values: "day", "hour", "minute", "second".
     */
    @JsonProperty("timeGranularity")
    public String timeGranularity() {
      return timeGranularity;
    }

    /**
     * 时间范围变量的起始时间
     */
    @JsonProperty("timeRangeStart")
    public String timeRangeStart() {
      return timeRangeStart;
    }

    /**
     * 时间范围变量的结束时间
     */
    @JsonProperty("timeRangeEnd")
    public String timeRangeEnd() {
      return timeRangeEnd;
    }

    /**
     * 知识库选择变量的可选知识库列表
     */
    @JsonProperty("datasetOptions")
    public List<ChatAgentHelperVariantAppChatConfigVariablesItemDatasetOptionsItem> datasetOptions() {
      return datasetOptions;
    }

    /**
     * 变量在编辑器中的自定义输入配置
     */
    @JsonProperty("customInputConfig")
    public ChatAgentHelperVariantAppChatConfigVariablesItemCustomInputConfig customInputConfig() {
      return customInputConfig;
    }

    /**
     * 变量输入组件类型
     * Allowed values: "input", "textarea", "numberInput", "select", "multipleSelect", "timePointSelect", "timeRangeSelect", "switch", "password", "file", "llmSelect", "datasetSelect", "custom", "internal".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 变量用途说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 选择类变量的可选项
     */
    @JsonProperty("list")
    public List<ChatAgentHelperVariantAppChatConfigVariablesItemListItem> list() {
      return list;
    }

    /**
     * 已废弃：旧版枚举变量选项
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("enums")
    public List<ChatAgentHelperVariantAppChatConfigVariablesItemEnumsItem> enums() {
      return enums;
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
   * 自动执行配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigAutoExecute {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("defaultPrompt")
    private String defaultPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigAutoExecute() {}

    /**
     * 是否在进入会话后自动触发应用执行
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 自动执行时注入的默认用户问题
     */
    @JsonProperty("defaultPrompt")
    public String defaultPrompt() {
      return defaultPrompt;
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
   * 问题引导配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigQuestionGuide {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("modelId")
    private String modelId;

    @Deprecated
    @JsonProperty("model")
    private String model;

    @JsonProperty("customPrompt")
    private String customPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigQuestionGuide() {}

    /**
     * 是否开启问题引导
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 生成问题引导时使用的模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 生成问题引导时使用的旧模型标识
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 生成问题引导时追加的自定义提示词
     */
    @JsonProperty("customPrompt")
    public String customPrompt() {
      return customPrompt;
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
   * 语音播报配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigTtsConfig {
    @JsonProperty("type")
    private String type;

    @JsonProperty("modelId")
    private String modelId;

    @Deprecated
    @JsonProperty("model")
    private String model;

    @JsonProperty("voice")
    private String voice;

    @JsonProperty("speed")
    private Double speed;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigTtsConfig() {}

    /**
     * 语音播报方式：关闭、浏览器播报或模型播报
     * Allowed values: "none", "web", "model".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 模型播报时使用的语音模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 模型播报时使用的语音模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 模型播报时使用的音色
     */
    @JsonProperty("voice")
    public String voice() {
      return voice;
    }

    /**
     * 语音播报速度
     */
    @JsonProperty("speed")
    public Double speed() {
      return speed;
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
   * 语音输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigWhisperConfig {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("autoSend")
    private Boolean autoSend;

    @JsonProperty("autoTTSResponse")
    private Boolean autoTtsResponse;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigWhisperConfig() {}

    /**
     * 是否开启语音输入识别
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 语音识别完成后是否自动发送问题
     */
    @JsonProperty("autoSend")
    public Boolean autoSend() {
      return autoSend;
    }

    /**
     * 语音输入后是否自动播报应用回复
     */
    @JsonProperty("autoTTSResponse")
    public Boolean autoTtsResponse() {
      return autoTtsResponse;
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
   * 定时触发配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigScheduledTriggerConfig {
    @JsonProperty("cronString")
    private String cronString;

    @JsonProperty("timezone")
    private String timezone;

    @JsonProperty("defaultPrompt")
    private String defaultPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigScheduledTriggerConfig() {}

    /**
     * 定时触发表达式
     */
    @JsonProperty("cronString")
    public String cronString() {
      return cronString;
    }

    /**
     * 定时触发使用的时区
     */
    @JsonProperty("timezone")
    public String timezone() {
      return timezone;
    }

    /**
     * 定时触发时注入的默认用户问题
     */
    @JsonProperty("defaultPrompt")
    public String defaultPrompt() {
      return defaultPrompt;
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
   * 对话输入引导配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigChatInputGuide {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("customUrl")
    private String customUrl;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigChatInputGuide() {}

    /**
     * 是否开启对话输入引导
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 自定义输入引导页面地址
     */
    @JsonProperty("customUrl")
    public String customUrl() {
      return customUrl;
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
   * 对话文件选择配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfigFileSelectConfig {
    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("canSelectFile")
    private Boolean canSelectFile;

    @JsonProperty("customPdfParse")
    private Boolean customPdfParse;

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

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigFileSelectConfig() {}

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
     * 是否使用自定义 PDF 解析配置
     */
    @JsonProperty("customPdfParse")
    public Boolean customPdfParse() {
      return customPdfParse;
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
  public static final class ChatAgentHelperVariantAppChatConfigEntryPointsItem {
    @JsonProperty("id")
    private String id;

    @JsonProperty("name")
    private String name;

    @JsonProperty("icon")
    private String icon;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfigEntryPointsItem() {}

    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("icon")
    public String icon() {
      return icon;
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
   * 聊天配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppChatConfig {
    @JsonProperty("welcomeText")
    private String welcomeText;

    @JsonProperty("welcomeConfig")
    private ChatAgentHelperVariantAppChatConfigWelcomeConfig welcomeConfig;

    @JsonProperty("variables")
    private List<ChatAgentHelperVariantAppChatConfigVariablesItem> variables;

    @JsonProperty("autoExecute")
    private ChatAgentHelperVariantAppChatConfigAutoExecute autoExecute;

    @JsonProperty("questionGuide")
    private ChatAgentHelperVariantAppChatConfigQuestionGuide questionGuide;

    @JsonProperty("ttsConfig")
    private ChatAgentHelperVariantAppChatConfigTtsConfig ttsConfig;

    @JsonProperty("whisperConfig")
    private ChatAgentHelperVariantAppChatConfigWhisperConfig whisperConfig;

    @JsonProperty("scheduledTriggerConfig")
    private ChatAgentHelperVariantAppChatConfigScheduledTriggerConfig scheduledTriggerConfig;

    @JsonProperty("chatInputGuide")
    private ChatAgentHelperVariantAppChatConfigChatInputGuide chatInputGuide;

    @JsonProperty("fileSelectConfig")
    private ChatAgentHelperVariantAppChatConfigFileSelectConfig fileSelectConfig;

    @JsonProperty("entryPoints")
    private List<ChatAgentHelperVariantAppChatConfigEntryPointsItem> entryPoints;

    @JsonProperty("instruction")
    private String instruction;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppChatConfig() {}

    /**
     * 新会话开始时展示给用户的欢迎语
     */
    @JsonProperty("welcomeText")
    public String welcomeText() {
      return welcomeText;
    }

    /**
     * 开场白配置
     */
    @JsonProperty("welcomeConfig")
    public ChatAgentHelperVariantAppChatConfigWelcomeConfig welcomeConfig() {
      return welcomeConfig;
    }

    /**
     * 应用启动对话前需要用户填写的变量列表
     */
    @JsonProperty("variables")
    public List<ChatAgentHelperVariantAppChatConfigVariablesItem> variables() {
      return variables;
    }

    /**
     * 自动执行配置
     */
    @JsonProperty("autoExecute")
    public ChatAgentHelperVariantAppChatConfigAutoExecute autoExecute() {
      return autoExecute;
    }

    /**
     * 问题引导配置
     */
    @JsonProperty("questionGuide")
    public ChatAgentHelperVariantAppChatConfigQuestionGuide questionGuide() {
      return questionGuide;
    }

    /**
     * 语音播报配置
     */
    @JsonProperty("ttsConfig")
    public ChatAgentHelperVariantAppChatConfigTtsConfig ttsConfig() {
      return ttsConfig;
    }

    /**
     * 语音输入配置
     */
    @JsonProperty("whisperConfig")
    public ChatAgentHelperVariantAppChatConfigWhisperConfig whisperConfig() {
      return whisperConfig;
    }

    /**
     * 定时触发配置
     */
    @JsonProperty("scheduledTriggerConfig")
    public ChatAgentHelperVariantAppChatConfigScheduledTriggerConfig scheduledTriggerConfig() {
      return scheduledTriggerConfig;
    }

    /**
     * 对话输入引导配置
     */
    @JsonProperty("chatInputGuide")
    public ChatAgentHelperVariantAppChatConfigChatInputGuide chatInputGuide() {
      return chatInputGuide;
    }

    /**
     * 对话文件选择配置
     */
    @JsonProperty("fileSelectConfig")
    public ChatAgentHelperVariantAppChatConfigFileSelectConfig fileSelectConfig() {
      return fileSelectConfig;
    }

    /**
     * 应用对话页的功能入口列表
     */
    @JsonProperty("entryPoints")
    public List<ChatAgentHelperVariantAppChatConfigEntryPointsItem> entryPoints() {
      return entryPoints;
    }

    /**
     * 应用对话页展示给用户的使用说明
     */
    @JsonProperty("instruction")
    public String instruction() {
      return instruction;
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
  public static final class ChatAgentHelperVariantAppPluginInputsItemMarkListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private Double value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemMarkListItem() {}

    /**
     * 刻度展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 刻度值
     */
    @JsonProperty("value")
    public Double value() {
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
  public static final class ChatAgentHelperVariantAppPluginInputsItemDatasetOptionsItemVectorModel {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemDatasetOptionsItemVectorModel() {}

    /**
     * 知识库绑定的向量模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 知识库使用的向量模型（兼容历史数据）
     */
    @JsonProperty("model")
    public String model() {
      return model;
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
  public static final class ChatAgentHelperVariantAppPluginInputsItemDatasetOptionsItem {
    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("name")
    private String name;

    @JsonProperty("vectorModel")
    private ChatAgentHelperVariantAppPluginInputsItemDatasetOptionsItemVectorModel vectorModel;

    @JsonProperty("error")
    private String error;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemDatasetOptionsItem() {}

    /**
     * 可选知识库 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 可选知识库头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 可选知识库名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("vectorModel")
    public ChatAgentHelperVariantAppPluginInputsItemDatasetOptionsItemVectorModel vectorModel() {
      return vectorModel;
    }

    @JsonProperty("error")
    public String error() {
      return error;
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
   * 变量在编辑器中的自定义输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItemCustomInputConfig {
    @JsonProperty("selectValueTypeList")
    private List<String> selectValueTypeList;

    @JsonProperty("showDefaultValue")
    private Boolean showDefaultValue;

    @JsonProperty("showDescription")
    private Boolean showDescription;

    @JsonProperty("hideBottomDivider")
    private Boolean hideBottomDivider;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemCustomInputConfig() {}

    /**
     * 自定义输入允许选择的数据类型列表
     */
    @JsonProperty("selectValueTypeList")
    public List<String> selectValueTypeList() {
      return selectValueTypeList;
    }

    /**
     * 是否在编辑器中展示默认值配置
     */
    @JsonProperty("showDefaultValue")
    public Boolean showDefaultValue() {
      return showDefaultValue;
    }

    /**
     * 是否在编辑器中展示字段说明配置
     */
    @JsonProperty("showDescription")
    public Boolean showDescription() {
      return showDescription;
    }

    /**
     * 是否隐藏变量编辑区域底部分割线
     */
    @JsonProperty("hideBottomDivider")
    public Boolean hideBottomDivider() {
      return hideBottomDivider;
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
   * ChatAgentHelperVariantAppPluginInputsItemInputListItemValue Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant1 {
    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant1() {}

    /**
     * 密钥明文值；服务端保存时会加密为 secret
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
   * ChatAgentHelperVariantAppPluginInputsItemInputListItemValue Variant2 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant2 {
    @JsonProperty("secret")
    private String secret;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant2() {}

    /**
     * 已加密或脱敏后的密钥值
     */
    @JsonProperty("secret")
    public String secret() {
      return secret;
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
   * 工作流变量引用，运行时解析后按目标类型校验。请求头必须为字符串，系统工具参数必须为标量；引用数组仅保留结构兼容，不放宽目标类型要求。
   */
  public static final class ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3Ref {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3Ref(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3Ref fromJson(JsonNode rawJson) {
      return new ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3Ref(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<List<Object>>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<List<Object>>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<List<Object>> list() {
      return asList().orElse(null);
    }
  }

  /**
   * ChatAgentHelperVariantAppPluginInputsItemInputListItemValue Variant3 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3 {
    @JsonProperty("ref")
    private ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3Ref ref;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3() {}

    /**
     * 工作流变量引用，运行时解析后按目标类型校验。请求头必须为字符串，系统工具参数必须为标量；引用数组仅保留结构兼容，不放宽目标类型要求。
     */
    @JsonProperty("ref")
    public ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3Ref ref() {
      return ref;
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

  public static final class ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4Value {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4Value(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4Value fromJson(JsonNode rawJson) {
      return new ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4Value(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isNumber() {
      return rawJson != null && rawJson.isNumber();
    }

    public Optional<Double> asNumber() {
      return isNumber() ? Optional.of(rawJson.asDouble()) : Optional.empty();
    }

    public boolean isBoolean() {
      return rawJson != null && rawJson.isBoolean();
    }

    public Optional<Boolean> asBoolean() {
      return isBoolean() ? Optional.of(rawJson.asBoolean()) : Optional.empty();
    }
  }

  /**
   * ChatAgentHelperVariantAppPluginInputsItemInputListItemValue Variant4 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4 {
    @JsonProperty("value")
    private ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4Value value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4() {}

    @JsonProperty("value")
    public ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4Value value() {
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
   * 输入配置默认值或密钥值
   */
  public static final class ChatAgentHelperVariantAppPluginInputsItemInputListItemValue {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatAgentHelperVariantAppPluginInputsItemInputListItemValue(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatAgentHelperVariantAppPluginInputsItemInputListItemValue fromJson(JsonNode rawJson) {
      return new ChatAgentHelperVariantAppPluginInputsItemInputListItemValue(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("value") && rawJson.path("value").isTextual();
    }

    public Optional<ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject() && rawJson.has("secret");
    }

    public Optional<ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant3() {
      return rawJson != null && rawJson.isObject() && rawJson.has("ref");
    }

    public Optional<ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3> asVariant3() {
      if (!isVariant3()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant3.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant4() {
      return rawJson != null && rawJson.isObject() && rawJson.has("value") && (rawJson.path("value").isNumber() || rawJson.path("value").isBoolean());
    }

    public Optional<ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4> asVariant4() {
      if (!isVariant4()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatAgentHelperVariantAppPluginInputsItemInputListItemValueVariant4.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItemInputListItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemInputListItemListItem() {}

    /**
     * 配置项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 配置项实际值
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItemInputListItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("description")
    private String description;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("inputType")
    private String inputType;

    @JsonProperty("value")
    private ChatAgentHelperVariantAppPluginInputsItemInputListItemValue value;

    @JsonProperty("list")
    private List<ChatAgentHelperVariantAppPluginInputsItemInputListItemListItem> list;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemInputListItem() {}

    /**
     * 输入配置键名
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 输入配置展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 输入配置说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 输入配置占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 该输入配置是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 输入配置渲染组件类型
     * Allowed values: "input", "numberInput", "secret", "switch", "select".
     */
    @JsonProperty("inputType")
    public String inputType() {
      return inputType;
    }

    /**
     * 输入配置默认值或密钥值
     */
    @JsonProperty("value")
    public ChatAgentHelperVariantAppPluginInputsItemInputListItemValue value() {
      return value;
    }

    /**
     * 选择类输入配置的可选项
     */
    @JsonProperty("list")
    public List<ChatAgentHelperVariantAppPluginInputsItemInputListItemListItem> list() {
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
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    @JsonProperty("icon")
    private String icon;

    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemListItem() {}

    /**
     * 变量选项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量选项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 变量选项图标
     */
    @JsonProperty("icon")
    public String icon() {
      return icon;
    }

    /**
     * 变量选项说明
     */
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItemEnumsItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("label")
    private String label;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItemEnumsItem() {}

    /**
     * 枚举项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 枚举项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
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
   * 工作流节点输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantAppPluginInputsItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("valueType")
    private String valueType;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("defaultValue")
    private Object defaultValue;

    @JsonProperty("referencePlaceholder")
    private String referencePlaceholder;

    @JsonProperty("isRichText")
    private Boolean isRichText;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("maxLength")
    private Long maxLength;

    @JsonProperty("minLength")
    private Long minLength;

    @JsonProperty("markList")
    private List<ChatAgentHelperVariantAppPluginInputsItemMarkListItem> markList;

    @JsonProperty("step")
    private Double step;

    @JsonProperty("max")
    private Double max;

    @JsonProperty("min")
    private Double min;

    @JsonProperty("precision")
    private Double precision;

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

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("timeGranularity")
    private String timeGranularity;

    @JsonProperty("timeRangeStart")
    private String timeRangeStart;

    @JsonProperty("timeRangeEnd")
    private String timeRangeEnd;

    @JsonProperty("datasetOptions")
    private List<ChatAgentHelperVariantAppPluginInputsItemDatasetOptionsItem> datasetOptions;

    @JsonProperty("customInputConfig")
    private ChatAgentHelperVariantAppPluginInputsItemCustomInputConfig customInputConfig;

    @JsonProperty("selectedType")
    private String selectedType;

    @JsonProperty("renderTypeList")
    private List<String> renderTypeList;

    @JsonProperty("valueDesc")
    private String valueDesc;

    @JsonProperty("value")
    private Object value;

    @JsonProperty("debugLabel")
    private String debugLabel;

    @JsonProperty("description")
    private String description;

    @JsonProperty("toolDescription")
    private String toolDescription;

    @JsonProperty("defaultToAgentGenerated")
    private Boolean defaultToAgentGenerated;

    @JsonProperty("canAgentGenerated")
    private Boolean canAgentGenerated;

    @JsonProperty("customJsonSchema")
    private Map<String, Object> customJsonSchema;

    @JsonProperty("enum")
    private String enum_;

    @JsonProperty("inputList")
    private List<ChatAgentHelperVariantAppPluginInputsItemInputListItem> inputList;

    @JsonProperty("canEdit")
    private Boolean canEdit;

    @JsonProperty("isPro")
    private Boolean isPro;

    @JsonProperty("isToolOutput")
    private Boolean isToolOutput;

    @JsonProperty("deprecated")
    private Boolean deprecated;

    @JsonProperty("list")
    private List<ChatAgentHelperVariantAppPluginInputsItemListItem> list;

    @Deprecated
    @JsonProperty("enums")
    private List<ChatAgentHelperVariantAppPluginInputsItemEnumsItem> enums;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantAppPluginInputsItem() {}

    /**
     * 变量键名，用于在提示词或工作流中引用该输入
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 变量展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量值的数据类型
     * Allowed values: "string", "number", "boolean", "object", "arrayString", "arrayNumber", "arrayBoolean", "arrayObject", "arrayAny", "any", "chatHistory", "datasetQuote", "dynamic", "selectDataset", "selectApp".
     */
    @JsonProperty("valueType")
    public String valueType() {
      return valueType;
    }

    /**
     * 该变量是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 变量默认值
     */
    @JsonProperty("defaultValue")
    public Object defaultValue() {
      return defaultValue;
    }

    /**
     * 引用变量时展示的占位提示
     */
    @JsonProperty("referencePlaceholder")
    public String referencePlaceholder() {
      return referencePlaceholder;
    }

    /**
     * 是否使用富文本编辑器输入
     */
    @JsonProperty("isRichText")
    public Boolean isRichText() {
      return isRichText;
    }

    /**
     * 变量输入框占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 文本变量最大输入长度
     */
    @JsonProperty("maxLength")
    public Long maxLength() {
      return maxLength;
    }

    /**
     * 文本变量最小输入长度
     */
    @JsonProperty("minLength")
    public Long minLength() {
      return minLength;
    }

    /**
     * 数值滑块变量的刻度配置
     */
    @JsonProperty("markList")
    public List<ChatAgentHelperVariantAppPluginInputsItemMarkListItem> markList() {
      return markList;
    }

    /**
     * 数值变量步进值
     */
    @JsonProperty("step")
    public Double step() {
      return step;
    }

    /**
     * 数值变量最大值
     */
    @JsonProperty("max")
    public Double max() {
      return max;
    }

    /**
     * 数值变量最小值
     */
    @JsonProperty("min")
    public Double min() {
      return min;
    }

    /**
     * 数值变量小数精度
     */
    @JsonProperty("precision")
    public Double precision() {
      return precision;
    }

    /**
     * 该变量是否允许选择普通文件
     */
    @JsonProperty("canSelectFile")
    public Boolean canSelectFile() {
      return canSelectFile;
    }

    /**
     * 该变量是否允许选择图片
     */
    @JsonProperty("canSelectImg")
    public Boolean canSelectImg() {
      return canSelectImg;
    }

    /**
     * 该变量是否允许选择视频
     */
    @JsonProperty("canSelectVideo")
    public Boolean canSelectVideo() {
      return canSelectVideo;
    }

    /**
     * 该变量是否允许选择音频
     */
    @JsonProperty("canSelectAudio")
    public Boolean canSelectAudio() {
      return canSelectAudio;
    }

    /**
     * 该变量是否允许选择自定义扩展名文件
     */
    @JsonProperty("canSelectCustomFileExtension")
    public Boolean canSelectCustomFileExtension() {
      return canSelectCustomFileExtension;
    }

    /**
     * 该变量允许选择的自定义文件扩展名列表
     */
    @JsonProperty("customFileExtensionList")
    public List<String> customFileExtensionList() {
      return customFileExtensionList;
    }

    /**
     * 该变量是否允许从本地上传文件
     */
    @JsonProperty("canLocalUpload")
    public Boolean canLocalUpload() {
      return canLocalUpload;
    }

    /**
     * 该变量是否允许通过 URL 引入文件
     */
    @JsonProperty("canUrlUpload")
    public Boolean canUrlUpload() {
      return canUrlUpload;
    }

    /**
     * 该变量允许选择的最大文件数量
     */
    @JsonProperty("maxFiles")
    public Long maxFiles() {
      return maxFiles;
    }

    /**
     * 时间变量的选择粒度
     * Allowed values: "day", "hour", "minute", "second".
     */
    @JsonProperty("timeGranularity")
    public String timeGranularity() {
      return timeGranularity;
    }

    /**
     * 时间范围变量的起始时间
     */
    @JsonProperty("timeRangeStart")
    public String timeRangeStart() {
      return timeRangeStart;
    }

    /**
     * 时间范围变量的结束时间
     */
    @JsonProperty("timeRangeEnd")
    public String timeRangeEnd() {
      return timeRangeEnd;
    }

    /**
     * 知识库选择变量的可选知识库列表
     */
    @JsonProperty("datasetOptions")
    public List<ChatAgentHelperVariantAppPluginInputsItemDatasetOptionsItem> datasetOptions() {
      return datasetOptions;
    }

    /**
     * 变量在编辑器中的自定义输入配置
     */
    @JsonProperty("customInputConfig")
    public ChatAgentHelperVariantAppPluginInputsItemCustomInputConfig customInputConfig() {
      return customInputConfig;
    }

    /**
     * 多类型输入当前选中的渲染组件类型
     * Allowed values: "reference", "input", "textarea", "numberInput", "switch", "select", "multipleSelect", "JSONEditor", "addInputParam", "customVariable", "selectApp", "selectLLMModel", "settingLLMModel", "selectDataset", "selectDatasetParamsModal", "settingDatasetQuotePrompt", "hidden", "custom", "selectSkill", "selectTool", "fileSelect", "timePointSelect", "timeRangeSelect", "password", "datasetTagFilter", "off", "agentGenerated".
     */
    @JsonProperty("selectedType")
    public String selectedType() {
      return selectedType;
    }

    /**
     * 该输入在编辑器中允许使用的渲染组件类型
     */
    @JsonProperty("renderTypeList")
    public List<String> renderTypeList() {
      return renderTypeList;
    }

    /**
     * 输入值说明，通常用于展示引用值含义
     */
    @JsonProperty("valueDesc")
    public String valueDesc() {
      return valueDesc;
    }

    /**
     * 节点输入当前值
     */
    @JsonProperty("value")
    public Object value() {
      return value;
    }

    /**
     * 调试模式下展示的输入名称
     */
    @JsonProperty("debugLabel")
    public String debugLabel() {
      return debugLabel;
    }

    /**
     * 节点输入说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 作为工具调用参数时的语义说明
     */
    @JsonProperty("toolDescription")
    public String toolDescription() {
      return toolDescription;
    }

    /**
     * 工具输入缺少保存选择时，是否默认由 Agent 生成
     */
    @JsonProperty("defaultToAgentGenerated")
    public Boolean defaultToAgentGenerated() {
      return defaultToAgentGenerated;
    }

    /**
     * 该输入是否允许由 Agent 生成；未设置时按输入组件类型判断
     */
    @JsonProperty("canAgentGenerated")
    public Boolean canAgentGenerated() {
      return canAgentGenerated;
    }

    /**
     * 工具参数自定义 JSON Schema 的 property 定义
     */
    @JsonProperty("customJsonSchema")
    public Map<String, Object> customJsonSchema() {
      return customJsonSchema;
    }

    /**
     * 已废弃：旧版枚举配置
     */
    @JsonProperty("enum")
    public String enum_() {
      return enum_;
    }

    /**
     * 系统输入配置项列表
     */
    @JsonProperty("inputList")
    public List<ChatAgentHelperVariantAppPluginInputsItemInputListItem> inputList() {
      return inputList;
    }

    /**
     * 该输入是否允许在编辑器中修改
     */
    @JsonProperty("canEdit")
    public Boolean canEdit() {
      return canEdit;
    }

    /**
     * 该输入是否为商业版能力
     */
    @JsonProperty("isPro")
    public Boolean isPro() {
      return isPro;
    }

    /**
     * 该输入是否来自工具输出
     */
    @JsonProperty("isToolOutput")
    public Boolean isToolOutput() {
      return isToolOutput;
    }

    /**
     * 该输入是否已废弃
     */
    @JsonProperty("deprecated")
    public Boolean deprecated() {
      return deprecated;
    }

    /**
     * 选择类变量的可选项
     */
    @JsonProperty("list")
    public List<ChatAgentHelperVariantAppPluginInputsItemListItem> list() {
      return list;
    }

    /**
     * 已废弃：旧版枚举变量选项
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("enums")
    public List<ChatAgentHelperVariantAppPluginInputsItemEnumsItem> enums() {
      return enums;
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
   * 应用配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariantApp {
    @JsonProperty("chatConfig")
    private ChatAgentHelperVariantAppChatConfig chatConfig;

    @JsonProperty("chatModels")
    private List<String> chatModels;

    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("intro")
    private String intro;

    @JsonProperty("canUse")
    private Boolean canUse;

    @JsonProperty("type")
    private String type;

    @JsonProperty("pluginInputs")
    private List<ChatAgentHelperVariantAppPluginInputsItem> pluginInputs;

    @JsonProperty("useAgentSandbox")
    private Boolean useAgentSandbox;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariantApp() {}

    /**
     * 聊天配置
     */
    @JsonProperty("chatConfig")
    public ChatAgentHelperVariantAppChatConfig chatConfig() {
      return chatConfig;
    }

    /**
     * 聊天模型
     */
    @JsonProperty("chatModels")
    public List<String> chatModels() {
      return chatModels;
    }

    /**
     * 应用名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 应用头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 应用简介
     */
    @JsonProperty("intro")
    public String intro() {
      return intro;
    }

    /**
     * 是否可用
     */
    @JsonProperty("canUse")
    public Boolean canUse() {
      return canUse;
    }

    /**
     * 应用类型
     * Allowed values: "folder", "toolFolder", "simple", "chatAgent", "advanced", "plugin", "toolSet", "httpToolSet", "hidden", "tool", "httpPlugin".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 插件输入
     */
    @JsonProperty("pluginInputs")
    public List<ChatAgentHelperVariantAppPluginInputsItem> pluginInputs() {
      return pluginInputs;
    }

    /**
     * 是否使用虚拟机
     */
    @JsonProperty("useAgentSandbox")
    public Boolean useAgentSandbox() {
      return useAgentSandbox;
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
   * ChatInitRes ChatAgentHelper variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatAgentHelperVariant {
    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("userAvatar")
    private String userAvatar;

    @JsonProperty("title")
    private String title;

    @JsonProperty("variables")
    private Map<String, Object> variables;

    @JsonProperty("chatGenerateStatus")
    private Long chatGenerateStatus;

    @JsonProperty("hasBeenRead")
    private Boolean hasBeenRead;

    @JsonProperty("activeInterrupts")
    private List<ChatAgentHelperVariantActiveInterruptsItem> activeInterrupts;

    @JsonProperty("app")
    private ChatAgentHelperVariantApp app;

    @JsonProperty("appId")
    private String appId;

    @JsonProperty("sourceType")
    private String sourceType;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatAgentHelperVariant() {}

    /**
     * 会话ID
     */
    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    /**
     * 用户头像
     */
    @JsonProperty("userAvatar")
    public String userAvatar() {
      return userAvatar;
    }

    /**
     * 对话标题
     */
    @JsonProperty("title")
    public String title() {
      return title;
    }

    /**
     * 全局变量值
     */
    @JsonProperty("variables")
    public Map<String, Object> variables() {
      return variables;
    }

    /**
     * 由 Redis 生成租约计算的运行状态：0=generating（生成中），1=done（空闲）
     * Allowed values: 0, 1.
     */
    @JsonProperty("chatGenerateStatus")
    public Long chatGenerateStatus() {
      return chatGenerateStatus;
    }

    /**
     * 是否已读
     */
    @JsonProperty("hasBeenRead")
    public Boolean hasBeenRead() {
      return hasBeenRead;
    }

    /**
     * 当前会话待处理的活跃交互卡片列表（由服务端断点与运行态权威投影）
     */
    @JsonProperty("activeInterrupts")
    public List<ChatAgentHelperVariantActiveInterruptsItem> activeInterrupts() {
      return activeInterrupts;
    }

    /**
     * 应用配置
     */
    @JsonProperty("app")
    public ChatAgentHelperVariantApp app() {
      return app;
    }

    /**
     * 应用 ID，仅 ChatAgentHelper 会话返回
     */
    @JsonProperty("appId")
    public String appId() {
      return appId;
    }

    /**
     * ChatAgentHelper 会话资源类型
     * Fixed value: "chatAgentHelper".
     */
    @JsonProperty("sourceType")
    public String sourceType() {
      return sourceType;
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
  public static final class Variant3VariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem() {}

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
  public static final class Variant3VariantActiveInterruptsItemUserSelectParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("userSelectOptions")
    private List<Variant3VariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem> userSelectOptions;

    @JsonProperty("userSelectedVal")
    private String userSelectedVal;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemUserSelectParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("userSelectOptions")
    public List<Variant3VariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem> userSelectOptions() {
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
   * Variant3VariantActiveInterruptsItem UserSelect variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantActiveInterruptsItemUserSelect {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant3VariantActiveInterruptsItemUserSelectParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemUserSelect() {}

    /**
     * Fixed value: "userSelect".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant3VariantActiveInterruptsItemUserSelectParams params() {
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
  public static final class Variant3VariantActiveInterruptsItemUserInputParamsInputFormItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemUserInputParamsInputFormItemListItem() {}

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
  public static final class Variant3VariantActiveInterruptsItemUserInputParamsInputFormItem {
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
    private List<Variant3VariantActiveInterruptsItemUserInputParamsInputFormItemListItem> list;

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemUserInputParamsInputFormItem() {}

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
    public List<Variant3VariantActiveInterruptsItemUserInputParamsInputFormItemListItem> list() {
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
  public static final class Variant3VariantActiveInterruptsItemUserInputParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("inputForm")
    private List<Variant3VariantActiveInterruptsItemUserInputParamsInputFormItem> inputForm;

    @Deprecated
    @JsonProperty("submitted")
    private Boolean submitted;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemUserInputParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("inputForm")
    public List<Variant3VariantActiveInterruptsItemUserInputParamsInputFormItem> inputForm() {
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
   * Variant3VariantActiveInterruptsItem UserInput variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantActiveInterruptsItemUserInput {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant3VariantActiveInterruptsItemUserInputParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemUserInput() {}

    /**
     * Fixed value: "userInput".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant3VariantActiveInterruptsItemUserInputParams params() {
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
  public static final class Variant3VariantActiveInterruptsItemPaymentPauseParams {
    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemPaymentPauseParams() {}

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
   * Variant3VariantActiveInterruptsItem PaymentPause variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantActiveInterruptsItemPaymentPause {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant3VariantActiveInterruptsItemPaymentPauseParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemPaymentPause() {}

    /**
     * Fixed value: "paymentPause".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant3VariantActiveInterruptsItemPaymentPauseParams params() {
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
  public static final class Variant3VariantActiveInterruptsItemAgentAskParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemAgentAskParams() {}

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
   * Variant3VariantActiveInterruptsItem AgentAsk variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantActiveInterruptsItemAgentAsk {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant3VariantActiveInterruptsItemAgentAskParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemAgentAsk() {}

    /**
     * Fixed value: "agentAsk".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant3VariantActiveInterruptsItemAgentAskParams params() {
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
  public static final class Variant3VariantActiveInterruptsItemWorkflowBuilderPreviewParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemWorkflowBuilderPreviewParams() {}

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
   * Variant3VariantActiveInterruptsItem WorkflowBuilderPreview variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantActiveInterruptsItemWorkflowBuilderPreview {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant3VariantActiveInterruptsItemWorkflowBuilderPreviewParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantActiveInterruptsItemWorkflowBuilderPreview() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant3VariantActiveInterruptsItemWorkflowBuilderPreviewParams params() {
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

  public static final class Variant3VariantActiveInterruptsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public Variant3VariantActiveInterruptsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static Variant3VariantActiveInterruptsItem fromJson(JsonNode rawJson) {
      return new Variant3VariantActiveInterruptsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isUserSelect() {
      return rawJson != null && rawJson.isObject() && "userSelect".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant3VariantActiveInterruptsItemUserSelect> asUserSelect() {
      if (!isUserSelect()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3VariantActiveInterruptsItemUserSelect.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isUserInput() {
      return rawJson != null && rawJson.isObject() && "userInput".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant3VariantActiveInterruptsItemUserInput> asUserInput() {
      if (!isUserInput()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3VariantActiveInterruptsItemUserInput.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isPaymentPause() {
      return rawJson != null && rawJson.isObject() && "paymentPause".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant3VariantActiveInterruptsItemPaymentPause> asPaymentPause() {
      if (!isPaymentPause()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3VariantActiveInterruptsItemPaymentPause.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isAgentAsk() {
      return rawJson != null && rawJson.isObject() && "agentAsk".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant3VariantActiveInterruptsItemAgentAsk> asAgentAsk() {
      if (!isAgentAsk()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3VariantActiveInterruptsItemAgentAsk.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreview() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant3VariantActiveInterruptsItemWorkflowBuilderPreview> asWorkflowBuilderPreview() {
      if (!isWorkflowBuilderPreview()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3VariantActiveInterruptsItemWorkflowBuilderPreview.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 开场白配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigWelcomeConfig {
    @JsonProperty("welcomeText")
    private String welcomeText;

    @JsonProperty("welcomeQuestions")
    private List<String> welcomeQuestions;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigWelcomeConfig() {}

    /**
     * 新会话开始时展示给用户的欢迎语
     */
    @JsonProperty("welcomeText")
    public String welcomeText() {
      return welcomeText;
    }

    /**
     * 开场白下方展示的预设问题列表
     */
    @JsonProperty("welcomeQuestions")
    public List<String> welcomeQuestions() {
      return welcomeQuestions;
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
  public static final class Variant3VariantAppChatConfigVariablesItemMarkListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private Double value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigVariablesItemMarkListItem() {}

    /**
     * 刻度展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 刻度值
     */
    @JsonProperty("value")
    public Double value() {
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
  public static final class Variant3VariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel() {}

    /**
     * 知识库绑定的向量模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 知识库使用的向量模型（兼容历史数据）
     */
    @JsonProperty("model")
    public String model() {
      return model;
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
  public static final class Variant3VariantAppChatConfigVariablesItemDatasetOptionsItem {
    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("name")
    private String name;

    @JsonProperty("vectorModel")
    private Variant3VariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel vectorModel;

    @JsonProperty("error")
    private String error;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigVariablesItemDatasetOptionsItem() {}

    /**
     * 可选知识库 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 可选知识库头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 可选知识库名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("vectorModel")
    public Variant3VariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel vectorModel() {
      return vectorModel;
    }

    @JsonProperty("error")
    public String error() {
      return error;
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
   * 变量在编辑器中的自定义输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigVariablesItemCustomInputConfig {
    @JsonProperty("selectValueTypeList")
    private List<String> selectValueTypeList;

    @JsonProperty("showDefaultValue")
    private Boolean showDefaultValue;

    @JsonProperty("showDescription")
    private Boolean showDescription;

    @JsonProperty("hideBottomDivider")
    private Boolean hideBottomDivider;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigVariablesItemCustomInputConfig() {}

    /**
     * 自定义输入允许选择的数据类型列表
     */
    @JsonProperty("selectValueTypeList")
    public List<String> selectValueTypeList() {
      return selectValueTypeList;
    }

    /**
     * 是否在编辑器中展示默认值配置
     */
    @JsonProperty("showDefaultValue")
    public Boolean showDefaultValue() {
      return showDefaultValue;
    }

    /**
     * 是否在编辑器中展示字段说明配置
     */
    @JsonProperty("showDescription")
    public Boolean showDescription() {
      return showDescription;
    }

    /**
     * 是否隐藏变量编辑区域底部分割线
     */
    @JsonProperty("hideBottomDivider")
    public Boolean hideBottomDivider() {
      return hideBottomDivider;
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
  public static final class Variant3VariantAppChatConfigVariablesItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    @JsonProperty("icon")
    private String icon;

    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigVariablesItemListItem() {}

    /**
     * 变量选项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量选项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 变量选项图标
     */
    @JsonProperty("icon")
    public String icon() {
      return icon;
    }

    /**
     * 变量选项说明
     */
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigVariablesItemEnumsItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("label")
    private String label;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigVariablesItemEnumsItem() {}

    /**
     * 枚举项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 枚举项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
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
   * 应用对话变量配置项
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigVariablesItem {
    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("canSelectFile")
    private Boolean canSelectFile;

    @JsonProperty("customPdfParse")
    private Boolean customPdfParse;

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

    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("valueType")
    private String valueType;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("defaultValue")
    private Object defaultValue;

    @JsonProperty("referencePlaceholder")
    private String referencePlaceholder;

    @JsonProperty("isRichText")
    private Boolean isRichText;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("maxLength")
    private Long maxLength;

    @JsonProperty("minLength")
    private Long minLength;

    @JsonProperty("markList")
    private List<Variant3VariantAppChatConfigVariablesItemMarkListItem> markList;

    @JsonProperty("step")
    private Double step;

    @JsonProperty("max")
    private Double max;

    @JsonProperty("min")
    private Double min;

    @JsonProperty("precision")
    private Double precision;

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    @JsonProperty("timeGranularity")
    private String timeGranularity;

    @JsonProperty("timeRangeStart")
    private String timeRangeStart;

    @JsonProperty("timeRangeEnd")
    private String timeRangeEnd;

    @JsonProperty("datasetOptions")
    private List<Variant3VariantAppChatConfigVariablesItemDatasetOptionsItem> datasetOptions;

    @JsonProperty("customInputConfig")
    private Variant3VariantAppChatConfigVariablesItemCustomInputConfig customInputConfig;

    @JsonProperty("type")
    private String type;

    @JsonProperty("description")
    private String description;

    @JsonProperty("list")
    private List<Variant3VariantAppChatConfigVariablesItemListItem> list;

    @Deprecated
    @JsonProperty("enums")
    private List<Variant3VariantAppChatConfigVariablesItemEnumsItem> enums;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigVariablesItem() {}

    /**
     * 该变量允许选择的最大文件数量
     */
    @JsonProperty("maxFiles")
    public Long maxFiles() {
      return maxFiles;
    }

    /**
     * 该变量是否允许选择普通文件
     */
    @JsonProperty("canSelectFile")
    public Boolean canSelectFile() {
      return canSelectFile;
    }

    /**
     * 是否使用自定义 PDF 解析配置
     */
    @JsonProperty("customPdfParse")
    public Boolean customPdfParse() {
      return customPdfParse;
    }

    /**
     * 该变量是否允许选择图片
     */
    @JsonProperty("canSelectImg")
    public Boolean canSelectImg() {
      return canSelectImg;
    }

    /**
     * 该变量是否允许选择视频
     */
    @JsonProperty("canSelectVideo")
    public Boolean canSelectVideo() {
      return canSelectVideo;
    }

    /**
     * 该变量是否允许选择音频
     */
    @JsonProperty("canSelectAudio")
    public Boolean canSelectAudio() {
      return canSelectAudio;
    }

    /**
     * 该变量是否允许选择自定义扩展名文件
     */
    @JsonProperty("canSelectCustomFileExtension")
    public Boolean canSelectCustomFileExtension() {
      return canSelectCustomFileExtension;
    }

    /**
     * 该变量允许选择的自定义文件扩展名列表
     */
    @JsonProperty("customFileExtensionList")
    public List<String> customFileExtensionList() {
      return customFileExtensionList;
    }

    /**
     * 变量键名，用于在提示词或工作流中引用该输入
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 变量展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量值的数据类型
     * Allowed values: "string", "number", "boolean", "object", "arrayString", "arrayNumber", "arrayBoolean", "arrayObject", "arrayAny", "any", "chatHistory", "datasetQuote", "dynamic", "selectDataset", "selectApp".
     */
    @JsonProperty("valueType")
    public String valueType() {
      return valueType;
    }

    /**
     * 该变量是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 变量默认值
     */
    @JsonProperty("defaultValue")
    public Object defaultValue() {
      return defaultValue;
    }

    /**
     * 引用变量时展示的占位提示
     */
    @JsonProperty("referencePlaceholder")
    public String referencePlaceholder() {
      return referencePlaceholder;
    }

    /**
     * 是否使用富文本编辑器输入
     */
    @JsonProperty("isRichText")
    public Boolean isRichText() {
      return isRichText;
    }

    /**
     * 变量输入框占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 文本变量最大输入长度
     */
    @JsonProperty("maxLength")
    public Long maxLength() {
      return maxLength;
    }

    /**
     * 文本变量最小输入长度
     */
    @JsonProperty("minLength")
    public Long minLength() {
      return minLength;
    }

    /**
     * 数值滑块变量的刻度配置
     */
    @JsonProperty("markList")
    public List<Variant3VariantAppChatConfigVariablesItemMarkListItem> markList() {
      return markList;
    }

    /**
     * 数值变量步进值
     */
    @JsonProperty("step")
    public Double step() {
      return step;
    }

    /**
     * 数值变量最大值
     */
    @JsonProperty("max")
    public Double max() {
      return max;
    }

    /**
     * 数值变量最小值
     */
    @JsonProperty("min")
    public Double min() {
      return min;
    }

    /**
     * 数值变量小数精度
     */
    @JsonProperty("precision")
    public Double precision() {
      return precision;
    }

    /**
     * 该变量是否允许从本地上传文件
     */
    @JsonProperty("canLocalUpload")
    public Boolean canLocalUpload() {
      return canLocalUpload;
    }

    /**
     * 该变量是否允许通过 URL 引入文件
     */
    @JsonProperty("canUrlUpload")
    public Boolean canUrlUpload() {
      return canUrlUpload;
    }

    /**
     * 时间变量的选择粒度
     * Allowed values: "day", "hour", "minute", "second".
     */
    @JsonProperty("timeGranularity")
    public String timeGranularity() {
      return timeGranularity;
    }

    /**
     * 时间范围变量的起始时间
     */
    @JsonProperty("timeRangeStart")
    public String timeRangeStart() {
      return timeRangeStart;
    }

    /**
     * 时间范围变量的结束时间
     */
    @JsonProperty("timeRangeEnd")
    public String timeRangeEnd() {
      return timeRangeEnd;
    }

    /**
     * 知识库选择变量的可选知识库列表
     */
    @JsonProperty("datasetOptions")
    public List<Variant3VariantAppChatConfigVariablesItemDatasetOptionsItem> datasetOptions() {
      return datasetOptions;
    }

    /**
     * 变量在编辑器中的自定义输入配置
     */
    @JsonProperty("customInputConfig")
    public Variant3VariantAppChatConfigVariablesItemCustomInputConfig customInputConfig() {
      return customInputConfig;
    }

    /**
     * 变量输入组件类型
     * Allowed values: "input", "textarea", "numberInput", "select", "multipleSelect", "timePointSelect", "timeRangeSelect", "switch", "password", "file", "llmSelect", "datasetSelect", "custom", "internal".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 变量用途说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 选择类变量的可选项
     */
    @JsonProperty("list")
    public List<Variant3VariantAppChatConfigVariablesItemListItem> list() {
      return list;
    }

    /**
     * 已废弃：旧版枚举变量选项
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("enums")
    public List<Variant3VariantAppChatConfigVariablesItemEnumsItem> enums() {
      return enums;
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
   * 自动执行配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigAutoExecute {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("defaultPrompt")
    private String defaultPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigAutoExecute() {}

    /**
     * 是否在进入会话后自动触发应用执行
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 自动执行时注入的默认用户问题
     */
    @JsonProperty("defaultPrompt")
    public String defaultPrompt() {
      return defaultPrompt;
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
   * 问题引导配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigQuestionGuide {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("modelId")
    private String modelId;

    @Deprecated
    @JsonProperty("model")
    private String model;

    @JsonProperty("customPrompt")
    private String customPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigQuestionGuide() {}

    /**
     * 是否开启问题引导
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 生成问题引导时使用的模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 生成问题引导时使用的旧模型标识
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 生成问题引导时追加的自定义提示词
     */
    @JsonProperty("customPrompt")
    public String customPrompt() {
      return customPrompt;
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
   * 语音播报配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigTtsConfig {
    @JsonProperty("type")
    private String type;

    @JsonProperty("modelId")
    private String modelId;

    @Deprecated
    @JsonProperty("model")
    private String model;

    @JsonProperty("voice")
    private String voice;

    @JsonProperty("speed")
    private Double speed;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigTtsConfig() {}

    /**
     * 语音播报方式：关闭、浏览器播报或模型播报
     * Allowed values: "none", "web", "model".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 模型播报时使用的语音模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 模型播报时使用的语音模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 模型播报时使用的音色
     */
    @JsonProperty("voice")
    public String voice() {
      return voice;
    }

    /**
     * 语音播报速度
     */
    @JsonProperty("speed")
    public Double speed() {
      return speed;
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
   * 语音输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigWhisperConfig {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("autoSend")
    private Boolean autoSend;

    @JsonProperty("autoTTSResponse")
    private Boolean autoTtsResponse;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigWhisperConfig() {}

    /**
     * 是否开启语音输入识别
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 语音识别完成后是否自动发送问题
     */
    @JsonProperty("autoSend")
    public Boolean autoSend() {
      return autoSend;
    }

    /**
     * 语音输入后是否自动播报应用回复
     */
    @JsonProperty("autoTTSResponse")
    public Boolean autoTtsResponse() {
      return autoTtsResponse;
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
   * 定时触发配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigScheduledTriggerConfig {
    @JsonProperty("cronString")
    private String cronString;

    @JsonProperty("timezone")
    private String timezone;

    @JsonProperty("defaultPrompt")
    private String defaultPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigScheduledTriggerConfig() {}

    /**
     * 定时触发表达式
     */
    @JsonProperty("cronString")
    public String cronString() {
      return cronString;
    }

    /**
     * 定时触发使用的时区
     */
    @JsonProperty("timezone")
    public String timezone() {
      return timezone;
    }

    /**
     * 定时触发时注入的默认用户问题
     */
    @JsonProperty("defaultPrompt")
    public String defaultPrompt() {
      return defaultPrompt;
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
   * 对话输入引导配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigChatInputGuide {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("customUrl")
    private String customUrl;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigChatInputGuide() {}

    /**
     * 是否开启对话输入引导
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 自定义输入引导页面地址
     */
    @JsonProperty("customUrl")
    public String customUrl() {
      return customUrl;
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
   * 对话文件选择配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfigFileSelectConfig {
    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("canSelectFile")
    private Boolean canSelectFile;

    @JsonProperty("customPdfParse")
    private Boolean customPdfParse;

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

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigFileSelectConfig() {}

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
     * 是否使用自定义 PDF 解析配置
     */
    @JsonProperty("customPdfParse")
    public Boolean customPdfParse() {
      return customPdfParse;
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
  public static final class Variant3VariantAppChatConfigEntryPointsItem {
    @JsonProperty("id")
    private String id;

    @JsonProperty("name")
    private String name;

    @JsonProperty("icon")
    private String icon;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfigEntryPointsItem() {}

    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("icon")
    public String icon() {
      return icon;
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
   * 聊天配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppChatConfig {
    @JsonProperty("welcomeText")
    private String welcomeText;

    @JsonProperty("welcomeConfig")
    private Variant3VariantAppChatConfigWelcomeConfig welcomeConfig;

    @JsonProperty("variables")
    private List<Variant3VariantAppChatConfigVariablesItem> variables;

    @JsonProperty("autoExecute")
    private Variant3VariantAppChatConfigAutoExecute autoExecute;

    @JsonProperty("questionGuide")
    private Variant3VariantAppChatConfigQuestionGuide questionGuide;

    @JsonProperty("ttsConfig")
    private Variant3VariantAppChatConfigTtsConfig ttsConfig;

    @JsonProperty("whisperConfig")
    private Variant3VariantAppChatConfigWhisperConfig whisperConfig;

    @JsonProperty("scheduledTriggerConfig")
    private Variant3VariantAppChatConfigScheduledTriggerConfig scheduledTriggerConfig;

    @JsonProperty("chatInputGuide")
    private Variant3VariantAppChatConfigChatInputGuide chatInputGuide;

    @JsonProperty("fileSelectConfig")
    private Variant3VariantAppChatConfigFileSelectConfig fileSelectConfig;

    @JsonProperty("entryPoints")
    private List<Variant3VariantAppChatConfigEntryPointsItem> entryPoints;

    @JsonProperty("instruction")
    private String instruction;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppChatConfig() {}

    /**
     * 新会话开始时展示给用户的欢迎语
     */
    @JsonProperty("welcomeText")
    public String welcomeText() {
      return welcomeText;
    }

    /**
     * 开场白配置
     */
    @JsonProperty("welcomeConfig")
    public Variant3VariantAppChatConfigWelcomeConfig welcomeConfig() {
      return welcomeConfig;
    }

    /**
     * 应用启动对话前需要用户填写的变量列表
     */
    @JsonProperty("variables")
    public List<Variant3VariantAppChatConfigVariablesItem> variables() {
      return variables;
    }

    /**
     * 自动执行配置
     */
    @JsonProperty("autoExecute")
    public Variant3VariantAppChatConfigAutoExecute autoExecute() {
      return autoExecute;
    }

    /**
     * 问题引导配置
     */
    @JsonProperty("questionGuide")
    public Variant3VariantAppChatConfigQuestionGuide questionGuide() {
      return questionGuide;
    }

    /**
     * 语音播报配置
     */
    @JsonProperty("ttsConfig")
    public Variant3VariantAppChatConfigTtsConfig ttsConfig() {
      return ttsConfig;
    }

    /**
     * 语音输入配置
     */
    @JsonProperty("whisperConfig")
    public Variant3VariantAppChatConfigWhisperConfig whisperConfig() {
      return whisperConfig;
    }

    /**
     * 定时触发配置
     */
    @JsonProperty("scheduledTriggerConfig")
    public Variant3VariantAppChatConfigScheduledTriggerConfig scheduledTriggerConfig() {
      return scheduledTriggerConfig;
    }

    /**
     * 对话输入引导配置
     */
    @JsonProperty("chatInputGuide")
    public Variant3VariantAppChatConfigChatInputGuide chatInputGuide() {
      return chatInputGuide;
    }

    /**
     * 对话文件选择配置
     */
    @JsonProperty("fileSelectConfig")
    public Variant3VariantAppChatConfigFileSelectConfig fileSelectConfig() {
      return fileSelectConfig;
    }

    /**
     * 应用对话页的功能入口列表
     */
    @JsonProperty("entryPoints")
    public List<Variant3VariantAppChatConfigEntryPointsItem> entryPoints() {
      return entryPoints;
    }

    /**
     * 应用对话页展示给用户的使用说明
     */
    @JsonProperty("instruction")
    public String instruction() {
      return instruction;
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
  public static final class Variant3VariantAppPluginInputsItemMarkListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private Double value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemMarkListItem() {}

    /**
     * 刻度展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 刻度值
     */
    @JsonProperty("value")
    public Double value() {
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
  public static final class Variant3VariantAppPluginInputsItemDatasetOptionsItemVectorModel {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemDatasetOptionsItemVectorModel() {}

    /**
     * 知识库绑定的向量模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 知识库使用的向量模型（兼容历史数据）
     */
    @JsonProperty("model")
    public String model() {
      return model;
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
  public static final class Variant3VariantAppPluginInputsItemDatasetOptionsItem {
    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("name")
    private String name;

    @JsonProperty("vectorModel")
    private Variant3VariantAppPluginInputsItemDatasetOptionsItemVectorModel vectorModel;

    @JsonProperty("error")
    private String error;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemDatasetOptionsItem() {}

    /**
     * 可选知识库 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 可选知识库头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 可选知识库名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("vectorModel")
    public Variant3VariantAppPluginInputsItemDatasetOptionsItemVectorModel vectorModel() {
      return vectorModel;
    }

    @JsonProperty("error")
    public String error() {
      return error;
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
   * 变量在编辑器中的自定义输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItemCustomInputConfig {
    @JsonProperty("selectValueTypeList")
    private List<String> selectValueTypeList;

    @JsonProperty("showDefaultValue")
    private Boolean showDefaultValue;

    @JsonProperty("showDescription")
    private Boolean showDescription;

    @JsonProperty("hideBottomDivider")
    private Boolean hideBottomDivider;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemCustomInputConfig() {}

    /**
     * 自定义输入允许选择的数据类型列表
     */
    @JsonProperty("selectValueTypeList")
    public List<String> selectValueTypeList() {
      return selectValueTypeList;
    }

    /**
     * 是否在编辑器中展示默认值配置
     */
    @JsonProperty("showDefaultValue")
    public Boolean showDefaultValue() {
      return showDefaultValue;
    }

    /**
     * 是否在编辑器中展示字段说明配置
     */
    @JsonProperty("showDescription")
    public Boolean showDescription() {
      return showDescription;
    }

    /**
     * 是否隐藏变量编辑区域底部分割线
     */
    @JsonProperty("hideBottomDivider")
    public Boolean hideBottomDivider() {
      return hideBottomDivider;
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
   * Variant3VariantAppPluginInputsItemInputListItemValue Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItemInputListItemValueVariant1 {
    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemInputListItemValueVariant1() {}

    /**
     * 密钥明文值；服务端保存时会加密为 secret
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
   * Variant3VariantAppPluginInputsItemInputListItemValue Variant2 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItemInputListItemValueVariant2 {
    @JsonProperty("secret")
    private String secret;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemInputListItemValueVariant2() {}

    /**
     * 已加密或脱敏后的密钥值
     */
    @JsonProperty("secret")
    public String secret() {
      return secret;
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
   * 工作流变量引用，运行时解析后按目标类型校验。请求头必须为字符串，系统工具参数必须为标量；引用数组仅保留结构兼容，不放宽目标类型要求。
   */
  public static final class Variant3VariantAppPluginInputsItemInputListItemValueVariant3Ref {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public Variant3VariantAppPluginInputsItemInputListItemValueVariant3Ref(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static Variant3VariantAppPluginInputsItemInputListItemValueVariant3Ref fromJson(JsonNode rawJson) {
      return new Variant3VariantAppPluginInputsItemInputListItemValueVariant3Ref(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<List<Object>>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<List<Object>>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<List<Object>> list() {
      return asList().orElse(null);
    }
  }

  /**
   * Variant3VariantAppPluginInputsItemInputListItemValue Variant3 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItemInputListItemValueVariant3 {
    @JsonProperty("ref")
    private Variant3VariantAppPluginInputsItemInputListItemValueVariant3Ref ref;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemInputListItemValueVariant3() {}

    /**
     * 工作流变量引用，运行时解析后按目标类型校验。请求头必须为字符串，系统工具参数必须为标量；引用数组仅保留结构兼容，不放宽目标类型要求。
     */
    @JsonProperty("ref")
    public Variant3VariantAppPluginInputsItemInputListItemValueVariant3Ref ref() {
      return ref;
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

  public static final class Variant3VariantAppPluginInputsItemInputListItemValueVariant4Value {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public Variant3VariantAppPluginInputsItemInputListItemValueVariant4Value(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static Variant3VariantAppPluginInputsItemInputListItemValueVariant4Value fromJson(JsonNode rawJson) {
      return new Variant3VariantAppPluginInputsItemInputListItemValueVariant4Value(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isNumber() {
      return rawJson != null && rawJson.isNumber();
    }

    public Optional<Double> asNumber() {
      return isNumber() ? Optional.of(rawJson.asDouble()) : Optional.empty();
    }

    public boolean isBoolean() {
      return rawJson != null && rawJson.isBoolean();
    }

    public Optional<Boolean> asBoolean() {
      return isBoolean() ? Optional.of(rawJson.asBoolean()) : Optional.empty();
    }
  }

  /**
   * Variant3VariantAppPluginInputsItemInputListItemValue Variant4 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItemInputListItemValueVariant4 {
    @JsonProperty("value")
    private Variant3VariantAppPluginInputsItemInputListItemValueVariant4Value value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemInputListItemValueVariant4() {}

    @JsonProperty("value")
    public Variant3VariantAppPluginInputsItemInputListItemValueVariant4Value value() {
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
   * 输入配置默认值或密钥值
   */
  public static final class Variant3VariantAppPluginInputsItemInputListItemValue {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public Variant3VariantAppPluginInputsItemInputListItemValue(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static Variant3VariantAppPluginInputsItemInputListItemValue fromJson(JsonNode rawJson) {
      return new Variant3VariantAppPluginInputsItemInputListItemValue(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("value") && rawJson.path("value").isTextual();
    }

    public Optional<Variant3VariantAppPluginInputsItemInputListItemValueVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3VariantAppPluginInputsItemInputListItemValueVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject() && rawJson.has("secret");
    }

    public Optional<Variant3VariantAppPluginInputsItemInputListItemValueVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3VariantAppPluginInputsItemInputListItemValueVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant3() {
      return rawJson != null && rawJson.isObject() && rawJson.has("ref");
    }

    public Optional<Variant3VariantAppPluginInputsItemInputListItemValueVariant3> asVariant3() {
      if (!isVariant3()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3VariantAppPluginInputsItemInputListItemValueVariant3.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant4() {
      return rawJson != null && rawJson.isObject() && rawJson.has("value") && (rawJson.path("value").isNumber() || rawJson.path("value").isBoolean());
    }

    public Optional<Variant3VariantAppPluginInputsItemInputListItemValueVariant4> asVariant4() {
      if (!isVariant4()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant3VariantAppPluginInputsItemInputListItemValueVariant4.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItemInputListItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemInputListItemListItem() {}

    /**
     * 配置项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 配置项实际值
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItemInputListItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("description")
    private String description;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("inputType")
    private String inputType;

    @JsonProperty("value")
    private Variant3VariantAppPluginInputsItemInputListItemValue value;

    @JsonProperty("list")
    private List<Variant3VariantAppPluginInputsItemInputListItemListItem> list;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemInputListItem() {}

    /**
     * 输入配置键名
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 输入配置展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 输入配置说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 输入配置占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 该输入配置是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 输入配置渲染组件类型
     * Allowed values: "input", "numberInput", "secret", "switch", "select".
     */
    @JsonProperty("inputType")
    public String inputType() {
      return inputType;
    }

    /**
     * 输入配置默认值或密钥值
     */
    @JsonProperty("value")
    public Variant3VariantAppPluginInputsItemInputListItemValue value() {
      return value;
    }

    /**
     * 选择类输入配置的可选项
     */
    @JsonProperty("list")
    public List<Variant3VariantAppPluginInputsItemInputListItemListItem> list() {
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
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    @JsonProperty("icon")
    private String icon;

    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemListItem() {}

    /**
     * 变量选项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量选项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 变量选项图标
     */
    @JsonProperty("icon")
    public String icon() {
      return icon;
    }

    /**
     * 变量选项说明
     */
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItemEnumsItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("label")
    private String label;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItemEnumsItem() {}

    /**
     * 枚举项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 枚举项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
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
   * 工作流节点输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantAppPluginInputsItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("valueType")
    private String valueType;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("defaultValue")
    private Object defaultValue;

    @JsonProperty("referencePlaceholder")
    private String referencePlaceholder;

    @JsonProperty("isRichText")
    private Boolean isRichText;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("maxLength")
    private Long maxLength;

    @JsonProperty("minLength")
    private Long minLength;

    @JsonProperty("markList")
    private List<Variant3VariantAppPluginInputsItemMarkListItem> markList;

    @JsonProperty("step")
    private Double step;

    @JsonProperty("max")
    private Double max;

    @JsonProperty("min")
    private Double min;

    @JsonProperty("precision")
    private Double precision;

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

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("timeGranularity")
    private String timeGranularity;

    @JsonProperty("timeRangeStart")
    private String timeRangeStart;

    @JsonProperty("timeRangeEnd")
    private String timeRangeEnd;

    @JsonProperty("datasetOptions")
    private List<Variant3VariantAppPluginInputsItemDatasetOptionsItem> datasetOptions;

    @JsonProperty("customInputConfig")
    private Variant3VariantAppPluginInputsItemCustomInputConfig customInputConfig;

    @JsonProperty("selectedType")
    private String selectedType;

    @JsonProperty("renderTypeList")
    private List<String> renderTypeList;

    @JsonProperty("valueDesc")
    private String valueDesc;

    @JsonProperty("value")
    private Object value;

    @JsonProperty("debugLabel")
    private String debugLabel;

    @JsonProperty("description")
    private String description;

    @JsonProperty("toolDescription")
    private String toolDescription;

    @JsonProperty("defaultToAgentGenerated")
    private Boolean defaultToAgentGenerated;

    @JsonProperty("canAgentGenerated")
    private Boolean canAgentGenerated;

    @JsonProperty("customJsonSchema")
    private Map<String, Object> customJsonSchema;

    @JsonProperty("enum")
    private String enum_;

    @JsonProperty("inputList")
    private List<Variant3VariantAppPluginInputsItemInputListItem> inputList;

    @JsonProperty("canEdit")
    private Boolean canEdit;

    @JsonProperty("isPro")
    private Boolean isPro;

    @JsonProperty("isToolOutput")
    private Boolean isToolOutput;

    @JsonProperty("deprecated")
    private Boolean deprecated;

    @JsonProperty("list")
    private List<Variant3VariantAppPluginInputsItemListItem> list;

    @Deprecated
    @JsonProperty("enums")
    private List<Variant3VariantAppPluginInputsItemEnumsItem> enums;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantAppPluginInputsItem() {}

    /**
     * 变量键名，用于在提示词或工作流中引用该输入
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 变量展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量值的数据类型
     * Allowed values: "string", "number", "boolean", "object", "arrayString", "arrayNumber", "arrayBoolean", "arrayObject", "arrayAny", "any", "chatHistory", "datasetQuote", "dynamic", "selectDataset", "selectApp".
     */
    @JsonProperty("valueType")
    public String valueType() {
      return valueType;
    }

    /**
     * 该变量是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 变量默认值
     */
    @JsonProperty("defaultValue")
    public Object defaultValue() {
      return defaultValue;
    }

    /**
     * 引用变量时展示的占位提示
     */
    @JsonProperty("referencePlaceholder")
    public String referencePlaceholder() {
      return referencePlaceholder;
    }

    /**
     * 是否使用富文本编辑器输入
     */
    @JsonProperty("isRichText")
    public Boolean isRichText() {
      return isRichText;
    }

    /**
     * 变量输入框占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 文本变量最大输入长度
     */
    @JsonProperty("maxLength")
    public Long maxLength() {
      return maxLength;
    }

    /**
     * 文本变量最小输入长度
     */
    @JsonProperty("minLength")
    public Long minLength() {
      return minLength;
    }

    /**
     * 数值滑块变量的刻度配置
     */
    @JsonProperty("markList")
    public List<Variant3VariantAppPluginInputsItemMarkListItem> markList() {
      return markList;
    }

    /**
     * 数值变量步进值
     */
    @JsonProperty("step")
    public Double step() {
      return step;
    }

    /**
     * 数值变量最大值
     */
    @JsonProperty("max")
    public Double max() {
      return max;
    }

    /**
     * 数值变量最小值
     */
    @JsonProperty("min")
    public Double min() {
      return min;
    }

    /**
     * 数值变量小数精度
     */
    @JsonProperty("precision")
    public Double precision() {
      return precision;
    }

    /**
     * 该变量是否允许选择普通文件
     */
    @JsonProperty("canSelectFile")
    public Boolean canSelectFile() {
      return canSelectFile;
    }

    /**
     * 该变量是否允许选择图片
     */
    @JsonProperty("canSelectImg")
    public Boolean canSelectImg() {
      return canSelectImg;
    }

    /**
     * 该变量是否允许选择视频
     */
    @JsonProperty("canSelectVideo")
    public Boolean canSelectVideo() {
      return canSelectVideo;
    }

    /**
     * 该变量是否允许选择音频
     */
    @JsonProperty("canSelectAudio")
    public Boolean canSelectAudio() {
      return canSelectAudio;
    }

    /**
     * 该变量是否允许选择自定义扩展名文件
     */
    @JsonProperty("canSelectCustomFileExtension")
    public Boolean canSelectCustomFileExtension() {
      return canSelectCustomFileExtension;
    }

    /**
     * 该变量允许选择的自定义文件扩展名列表
     */
    @JsonProperty("customFileExtensionList")
    public List<String> customFileExtensionList() {
      return customFileExtensionList;
    }

    /**
     * 该变量是否允许从本地上传文件
     */
    @JsonProperty("canLocalUpload")
    public Boolean canLocalUpload() {
      return canLocalUpload;
    }

    /**
     * 该变量是否允许通过 URL 引入文件
     */
    @JsonProperty("canUrlUpload")
    public Boolean canUrlUpload() {
      return canUrlUpload;
    }

    /**
     * 该变量允许选择的最大文件数量
     */
    @JsonProperty("maxFiles")
    public Long maxFiles() {
      return maxFiles;
    }

    /**
     * 时间变量的选择粒度
     * Allowed values: "day", "hour", "minute", "second".
     */
    @JsonProperty("timeGranularity")
    public String timeGranularity() {
      return timeGranularity;
    }

    /**
     * 时间范围变量的起始时间
     */
    @JsonProperty("timeRangeStart")
    public String timeRangeStart() {
      return timeRangeStart;
    }

    /**
     * 时间范围变量的结束时间
     */
    @JsonProperty("timeRangeEnd")
    public String timeRangeEnd() {
      return timeRangeEnd;
    }

    /**
     * 知识库选择变量的可选知识库列表
     */
    @JsonProperty("datasetOptions")
    public List<Variant3VariantAppPluginInputsItemDatasetOptionsItem> datasetOptions() {
      return datasetOptions;
    }

    /**
     * 变量在编辑器中的自定义输入配置
     */
    @JsonProperty("customInputConfig")
    public Variant3VariantAppPluginInputsItemCustomInputConfig customInputConfig() {
      return customInputConfig;
    }

    /**
     * 多类型输入当前选中的渲染组件类型
     * Allowed values: "reference", "input", "textarea", "numberInput", "switch", "select", "multipleSelect", "JSONEditor", "addInputParam", "customVariable", "selectApp", "selectLLMModel", "settingLLMModel", "selectDataset", "selectDatasetParamsModal", "settingDatasetQuotePrompt", "hidden", "custom", "selectSkill", "selectTool", "fileSelect", "timePointSelect", "timeRangeSelect", "password", "datasetTagFilter", "off", "agentGenerated".
     */
    @JsonProperty("selectedType")
    public String selectedType() {
      return selectedType;
    }

    /**
     * 该输入在编辑器中允许使用的渲染组件类型
     */
    @JsonProperty("renderTypeList")
    public List<String> renderTypeList() {
      return renderTypeList;
    }

    /**
     * 输入值说明，通常用于展示引用值含义
     */
    @JsonProperty("valueDesc")
    public String valueDesc() {
      return valueDesc;
    }

    /**
     * 节点输入当前值
     */
    @JsonProperty("value")
    public Object value() {
      return value;
    }

    /**
     * 调试模式下展示的输入名称
     */
    @JsonProperty("debugLabel")
    public String debugLabel() {
      return debugLabel;
    }

    /**
     * 节点输入说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 作为工具调用参数时的语义说明
     */
    @JsonProperty("toolDescription")
    public String toolDescription() {
      return toolDescription;
    }

    /**
     * 工具输入缺少保存选择时，是否默认由 Agent 生成
     */
    @JsonProperty("defaultToAgentGenerated")
    public Boolean defaultToAgentGenerated() {
      return defaultToAgentGenerated;
    }

    /**
     * 该输入是否允许由 Agent 生成；未设置时按输入组件类型判断
     */
    @JsonProperty("canAgentGenerated")
    public Boolean canAgentGenerated() {
      return canAgentGenerated;
    }

    /**
     * 工具参数自定义 JSON Schema 的 property 定义
     */
    @JsonProperty("customJsonSchema")
    public Map<String, Object> customJsonSchema() {
      return customJsonSchema;
    }

    /**
     * 已废弃：旧版枚举配置
     */
    @JsonProperty("enum")
    public String enum_() {
      return enum_;
    }

    /**
     * 系统输入配置项列表
     */
    @JsonProperty("inputList")
    public List<Variant3VariantAppPluginInputsItemInputListItem> inputList() {
      return inputList;
    }

    /**
     * 该输入是否允许在编辑器中修改
     */
    @JsonProperty("canEdit")
    public Boolean canEdit() {
      return canEdit;
    }

    /**
     * 该输入是否为商业版能力
     */
    @JsonProperty("isPro")
    public Boolean isPro() {
      return isPro;
    }

    /**
     * 该输入是否来自工具输出
     */
    @JsonProperty("isToolOutput")
    public Boolean isToolOutput() {
      return isToolOutput;
    }

    /**
     * 该输入是否已废弃
     */
    @JsonProperty("deprecated")
    public Boolean deprecated() {
      return deprecated;
    }

    /**
     * 选择类变量的可选项
     */
    @JsonProperty("list")
    public List<Variant3VariantAppPluginInputsItemListItem> list() {
      return list;
    }

    /**
     * 已废弃：旧版枚举变量选项
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("enums")
    public List<Variant3VariantAppPluginInputsItemEnumsItem> enums() {
      return enums;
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
   * 应用配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3VariantApp {
    @JsonProperty("chatConfig")
    private Variant3VariantAppChatConfig chatConfig;

    @JsonProperty("chatModels")
    private List<String> chatModels;

    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("intro")
    private String intro;

    @JsonProperty("canUse")
    private Boolean canUse;

    @JsonProperty("type")
    private String type;

    @JsonProperty("pluginInputs")
    private List<Variant3VariantAppPluginInputsItem> pluginInputs;

    @JsonProperty("useAgentSandbox")
    private Boolean useAgentSandbox;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3VariantApp() {}

    /**
     * 聊天配置
     */
    @JsonProperty("chatConfig")
    public Variant3VariantAppChatConfig chatConfig() {
      return chatConfig;
    }

    /**
     * 聊天模型
     */
    @JsonProperty("chatModels")
    public List<String> chatModels() {
      return chatModels;
    }

    /**
     * 应用名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 应用头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 应用简介
     */
    @JsonProperty("intro")
    public String intro() {
      return intro;
    }

    /**
     * 是否可用
     */
    @JsonProperty("canUse")
    public Boolean canUse() {
      return canUse;
    }

    /**
     * 应用类型
     * Allowed values: "folder", "toolFolder", "simple", "chatAgent", "advanced", "plugin", "toolSet", "httpToolSet", "hidden", "tool", "httpPlugin".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 插件输入
     */
    @JsonProperty("pluginInputs")
    public List<Variant3VariantAppPluginInputsItem> pluginInputs() {
      return pluginInputs;
    }

    /**
     * 是否使用虚拟机
     */
    @JsonProperty("useAgentSandbox")
    public Boolean useAgentSandbox() {
      return useAgentSandbox;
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
   * ChatInitRes Variant3 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant3Variant {
    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("userAvatar")
    private String userAvatar;

    @JsonProperty("title")
    private String title;

    @JsonProperty("variables")
    private Map<String, Object> variables;

    @JsonProperty("chatGenerateStatus")
    private Long chatGenerateStatus;

    @JsonProperty("hasBeenRead")
    private Boolean hasBeenRead;

    @JsonProperty("activeInterrupts")
    private List<Variant3VariantActiveInterruptsItem> activeInterrupts;

    @JsonProperty("app")
    private Variant3VariantApp app;

    @JsonProperty("appId")
    private String appId;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant3Variant() {}

    /**
     * 会话ID
     */
    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    /**
     * 用户头像
     */
    @JsonProperty("userAvatar")
    public String userAvatar() {
      return userAvatar;
    }

    /**
     * 对话标题
     */
    @JsonProperty("title")
    public String title() {
      return title;
    }

    /**
     * 全局变量值
     */
    @JsonProperty("variables")
    public Map<String, Object> variables() {
      return variables;
    }

    /**
     * 由 Redis 生成租约计算的运行状态：0=generating（生成中），1=done（空闲）
     * Allowed values: 0, 1.
     */
    @JsonProperty("chatGenerateStatus")
    public Long chatGenerateStatus() {
      return chatGenerateStatus;
    }

    /**
     * 是否已读
     */
    @JsonProperty("hasBeenRead")
    public Boolean hasBeenRead() {
      return hasBeenRead;
    }

    /**
     * 当前会话待处理的活跃交互卡片列表（由服务端断点与运行态权威投影）
     */
    @JsonProperty("activeInterrupts")
    public List<Variant3VariantActiveInterruptsItem> activeInterrupts() {
      return activeInterrupts;
    }

    /**
     * 应用配置
     */
    @JsonProperty("app")
    public Variant3VariantApp app() {
      return app;
    }

    /**
     * 应用 ID，仅 App 会话返回
     */
    @JsonProperty("appId")
    public String appId() {
      return appId;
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
  public static final class Variant4VariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem() {}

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
  public static final class Variant4VariantActiveInterruptsItemUserSelectParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("userSelectOptions")
    private List<Variant4VariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem> userSelectOptions;

    @JsonProperty("userSelectedVal")
    private String userSelectedVal;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemUserSelectParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("userSelectOptions")
    public List<Variant4VariantActiveInterruptsItemUserSelectParamsUserSelectOptionsItem> userSelectOptions() {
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
   * Variant4VariantActiveInterruptsItem UserSelect variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantActiveInterruptsItemUserSelect {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant4VariantActiveInterruptsItemUserSelectParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemUserSelect() {}

    /**
     * Fixed value: "userSelect".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant4VariantActiveInterruptsItemUserSelectParams params() {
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
  public static final class Variant4VariantActiveInterruptsItemUserInputParamsInputFormItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemUserInputParamsInputFormItemListItem() {}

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
  public static final class Variant4VariantActiveInterruptsItemUserInputParamsInputFormItem {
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
    private List<Variant4VariantActiveInterruptsItemUserInputParamsInputFormItemListItem> list;

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemUserInputParamsInputFormItem() {}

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
    public List<Variant4VariantActiveInterruptsItemUserInputParamsInputFormItemListItem> list() {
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
  public static final class Variant4VariantActiveInterruptsItemUserInputParams {
    @JsonProperty("description")
    private String description;

    @JsonProperty("inputForm")
    private List<Variant4VariantActiveInterruptsItemUserInputParamsInputFormItem> inputForm;

    @Deprecated
    @JsonProperty("submitted")
    private Boolean submitted;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemUserInputParams() {}

    @JsonProperty("description")
    public String description() {
      return description;
    }

    @JsonProperty("inputForm")
    public List<Variant4VariantActiveInterruptsItemUserInputParamsInputFormItem> inputForm() {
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
   * Variant4VariantActiveInterruptsItem UserInput variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantActiveInterruptsItemUserInput {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant4VariantActiveInterruptsItemUserInputParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemUserInput() {}

    /**
     * Fixed value: "userInput".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant4VariantActiveInterruptsItemUserInputParams params() {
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
  public static final class Variant4VariantActiveInterruptsItemPaymentPauseParams {
    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemPaymentPauseParams() {}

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
   * Variant4VariantActiveInterruptsItem PaymentPause variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantActiveInterruptsItemPaymentPause {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant4VariantActiveInterruptsItemPaymentPauseParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemPaymentPause() {}

    /**
     * Fixed value: "paymentPause".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant4VariantActiveInterruptsItemPaymentPauseParams params() {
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
  public static final class Variant4VariantActiveInterruptsItemAgentAskParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemAgentAskParams() {}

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
   * Variant4VariantActiveInterruptsItem AgentAsk variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantActiveInterruptsItemAgentAsk {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant4VariantActiveInterruptsItemAgentAskParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemAgentAsk() {}

    /**
     * Fixed value: "agentAsk".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant4VariantActiveInterruptsItemAgentAskParams params() {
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
  public static final class Variant4VariantActiveInterruptsItemWorkflowBuilderPreviewParams {
    @JsonProperty("toolCallId")
    private String toolCallId;

    @JsonProperty("arguments")
    private String arguments;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemWorkflowBuilderPreviewParams() {}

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
   * Variant4VariantActiveInterruptsItem WorkflowBuilderPreview variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantActiveInterruptsItemWorkflowBuilderPreview {
    @JsonProperty("type")
    private String type;

    @JsonProperty("params")
    private Variant4VariantActiveInterruptsItemWorkflowBuilderPreviewParams params;

    @JsonProperty("interruptId")
    private String interruptId;

    @JsonProperty("status")
    private String status;

    @JsonProperty("nodeName")
    private String nodeName;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantActiveInterruptsItemWorkflowBuilderPreview() {}

    /**
     * Fixed value: "workflowBuilderPreview".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("params")
    public Variant4VariantActiveInterruptsItemWorkflowBuilderPreviewParams params() {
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

  public static final class Variant4VariantActiveInterruptsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public Variant4VariantActiveInterruptsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static Variant4VariantActiveInterruptsItem fromJson(JsonNode rawJson) {
      return new Variant4VariantActiveInterruptsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isUserSelect() {
      return rawJson != null && rawJson.isObject() && "userSelect".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant4VariantActiveInterruptsItemUserSelect> asUserSelect() {
      if (!isUserSelect()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4VariantActiveInterruptsItemUserSelect.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isUserInput() {
      return rawJson != null && rawJson.isObject() && "userInput".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant4VariantActiveInterruptsItemUserInput> asUserInput() {
      if (!isUserInput()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4VariantActiveInterruptsItemUserInput.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isPaymentPause() {
      return rawJson != null && rawJson.isObject() && "paymentPause".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant4VariantActiveInterruptsItemPaymentPause> asPaymentPause() {
      if (!isPaymentPause()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4VariantActiveInterruptsItemPaymentPause.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isAgentAsk() {
      return rawJson != null && rawJson.isObject() && "agentAsk".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant4VariantActiveInterruptsItemAgentAsk> asAgentAsk() {
      if (!isAgentAsk()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4VariantActiveInterruptsItemAgentAsk.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isWorkflowBuilderPreview() {
      return rawJson != null && rawJson.isObject() && "workflowBuilderPreview".equals(rawJson.path("type").asText(""));
    }

    public Optional<Variant4VariantActiveInterruptsItemWorkflowBuilderPreview> asWorkflowBuilderPreview() {
      if (!isWorkflowBuilderPreview()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4VariantActiveInterruptsItemWorkflowBuilderPreview.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 开场白配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigWelcomeConfig {
    @JsonProperty("welcomeText")
    private String welcomeText;

    @JsonProperty("welcomeQuestions")
    private List<String> welcomeQuestions;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigWelcomeConfig() {}

    /**
     * 新会话开始时展示给用户的欢迎语
     */
    @JsonProperty("welcomeText")
    public String welcomeText() {
      return welcomeText;
    }

    /**
     * 开场白下方展示的预设问题列表
     */
    @JsonProperty("welcomeQuestions")
    public List<String> welcomeQuestions() {
      return welcomeQuestions;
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
  public static final class Variant4VariantAppChatConfigVariablesItemMarkListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private Double value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigVariablesItemMarkListItem() {}

    /**
     * 刻度展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 刻度值
     */
    @JsonProperty("value")
    public Double value() {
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
  public static final class Variant4VariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel() {}

    /**
     * 知识库绑定的向量模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 知识库使用的向量模型（兼容历史数据）
     */
    @JsonProperty("model")
    public String model() {
      return model;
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
  public static final class Variant4VariantAppChatConfigVariablesItemDatasetOptionsItem {
    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("name")
    private String name;

    @JsonProperty("vectorModel")
    private Variant4VariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel vectorModel;

    @JsonProperty("error")
    private String error;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigVariablesItemDatasetOptionsItem() {}

    /**
     * 可选知识库 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 可选知识库头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 可选知识库名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("vectorModel")
    public Variant4VariantAppChatConfigVariablesItemDatasetOptionsItemVectorModel vectorModel() {
      return vectorModel;
    }

    @JsonProperty("error")
    public String error() {
      return error;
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
   * 变量在编辑器中的自定义输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigVariablesItemCustomInputConfig {
    @JsonProperty("selectValueTypeList")
    private List<String> selectValueTypeList;

    @JsonProperty("showDefaultValue")
    private Boolean showDefaultValue;

    @JsonProperty("showDescription")
    private Boolean showDescription;

    @JsonProperty("hideBottomDivider")
    private Boolean hideBottomDivider;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigVariablesItemCustomInputConfig() {}

    /**
     * 自定义输入允许选择的数据类型列表
     */
    @JsonProperty("selectValueTypeList")
    public List<String> selectValueTypeList() {
      return selectValueTypeList;
    }

    /**
     * 是否在编辑器中展示默认值配置
     */
    @JsonProperty("showDefaultValue")
    public Boolean showDefaultValue() {
      return showDefaultValue;
    }

    /**
     * 是否在编辑器中展示字段说明配置
     */
    @JsonProperty("showDescription")
    public Boolean showDescription() {
      return showDescription;
    }

    /**
     * 是否隐藏变量编辑区域底部分割线
     */
    @JsonProperty("hideBottomDivider")
    public Boolean hideBottomDivider() {
      return hideBottomDivider;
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
  public static final class Variant4VariantAppChatConfigVariablesItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    @JsonProperty("icon")
    private String icon;

    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigVariablesItemListItem() {}

    /**
     * 变量选项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量选项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 变量选项图标
     */
    @JsonProperty("icon")
    public String icon() {
      return icon;
    }

    /**
     * 变量选项说明
     */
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigVariablesItemEnumsItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("label")
    private String label;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigVariablesItemEnumsItem() {}

    /**
     * 枚举项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 枚举项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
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
   * 应用对话变量配置项
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigVariablesItem {
    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("canSelectFile")
    private Boolean canSelectFile;

    @JsonProperty("customPdfParse")
    private Boolean customPdfParse;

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

    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("valueType")
    private String valueType;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("defaultValue")
    private Object defaultValue;

    @JsonProperty("referencePlaceholder")
    private String referencePlaceholder;

    @JsonProperty("isRichText")
    private Boolean isRichText;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("maxLength")
    private Long maxLength;

    @JsonProperty("minLength")
    private Long minLength;

    @JsonProperty("markList")
    private List<Variant4VariantAppChatConfigVariablesItemMarkListItem> markList;

    @JsonProperty("step")
    private Double step;

    @JsonProperty("max")
    private Double max;

    @JsonProperty("min")
    private Double min;

    @JsonProperty("precision")
    private Double precision;

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    @JsonProperty("timeGranularity")
    private String timeGranularity;

    @JsonProperty("timeRangeStart")
    private String timeRangeStart;

    @JsonProperty("timeRangeEnd")
    private String timeRangeEnd;

    @JsonProperty("datasetOptions")
    private List<Variant4VariantAppChatConfigVariablesItemDatasetOptionsItem> datasetOptions;

    @JsonProperty("customInputConfig")
    private Variant4VariantAppChatConfigVariablesItemCustomInputConfig customInputConfig;

    @JsonProperty("type")
    private String type;

    @JsonProperty("description")
    private String description;

    @JsonProperty("list")
    private List<Variant4VariantAppChatConfigVariablesItemListItem> list;

    @Deprecated
    @JsonProperty("enums")
    private List<Variant4VariantAppChatConfigVariablesItemEnumsItem> enums;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigVariablesItem() {}

    /**
     * 该变量允许选择的最大文件数量
     */
    @JsonProperty("maxFiles")
    public Long maxFiles() {
      return maxFiles;
    }

    /**
     * 该变量是否允许选择普通文件
     */
    @JsonProperty("canSelectFile")
    public Boolean canSelectFile() {
      return canSelectFile;
    }

    /**
     * 是否使用自定义 PDF 解析配置
     */
    @JsonProperty("customPdfParse")
    public Boolean customPdfParse() {
      return customPdfParse;
    }

    /**
     * 该变量是否允许选择图片
     */
    @JsonProperty("canSelectImg")
    public Boolean canSelectImg() {
      return canSelectImg;
    }

    /**
     * 该变量是否允许选择视频
     */
    @JsonProperty("canSelectVideo")
    public Boolean canSelectVideo() {
      return canSelectVideo;
    }

    /**
     * 该变量是否允许选择音频
     */
    @JsonProperty("canSelectAudio")
    public Boolean canSelectAudio() {
      return canSelectAudio;
    }

    /**
     * 该变量是否允许选择自定义扩展名文件
     */
    @JsonProperty("canSelectCustomFileExtension")
    public Boolean canSelectCustomFileExtension() {
      return canSelectCustomFileExtension;
    }

    /**
     * 该变量允许选择的自定义文件扩展名列表
     */
    @JsonProperty("customFileExtensionList")
    public List<String> customFileExtensionList() {
      return customFileExtensionList;
    }

    /**
     * 变量键名，用于在提示词或工作流中引用该输入
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 变量展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量值的数据类型
     * Allowed values: "string", "number", "boolean", "object", "arrayString", "arrayNumber", "arrayBoolean", "arrayObject", "arrayAny", "any", "chatHistory", "datasetQuote", "dynamic", "selectDataset", "selectApp".
     */
    @JsonProperty("valueType")
    public String valueType() {
      return valueType;
    }

    /**
     * 该变量是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 变量默认值
     */
    @JsonProperty("defaultValue")
    public Object defaultValue() {
      return defaultValue;
    }

    /**
     * 引用变量时展示的占位提示
     */
    @JsonProperty("referencePlaceholder")
    public String referencePlaceholder() {
      return referencePlaceholder;
    }

    /**
     * 是否使用富文本编辑器输入
     */
    @JsonProperty("isRichText")
    public Boolean isRichText() {
      return isRichText;
    }

    /**
     * 变量输入框占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 文本变量最大输入长度
     */
    @JsonProperty("maxLength")
    public Long maxLength() {
      return maxLength;
    }

    /**
     * 文本变量最小输入长度
     */
    @JsonProperty("minLength")
    public Long minLength() {
      return minLength;
    }

    /**
     * 数值滑块变量的刻度配置
     */
    @JsonProperty("markList")
    public List<Variant4VariantAppChatConfigVariablesItemMarkListItem> markList() {
      return markList;
    }

    /**
     * 数值变量步进值
     */
    @JsonProperty("step")
    public Double step() {
      return step;
    }

    /**
     * 数值变量最大值
     */
    @JsonProperty("max")
    public Double max() {
      return max;
    }

    /**
     * 数值变量最小值
     */
    @JsonProperty("min")
    public Double min() {
      return min;
    }

    /**
     * 数值变量小数精度
     */
    @JsonProperty("precision")
    public Double precision() {
      return precision;
    }

    /**
     * 该变量是否允许从本地上传文件
     */
    @JsonProperty("canLocalUpload")
    public Boolean canLocalUpload() {
      return canLocalUpload;
    }

    /**
     * 该变量是否允许通过 URL 引入文件
     */
    @JsonProperty("canUrlUpload")
    public Boolean canUrlUpload() {
      return canUrlUpload;
    }

    /**
     * 时间变量的选择粒度
     * Allowed values: "day", "hour", "minute", "second".
     */
    @JsonProperty("timeGranularity")
    public String timeGranularity() {
      return timeGranularity;
    }

    /**
     * 时间范围变量的起始时间
     */
    @JsonProperty("timeRangeStart")
    public String timeRangeStart() {
      return timeRangeStart;
    }

    /**
     * 时间范围变量的结束时间
     */
    @JsonProperty("timeRangeEnd")
    public String timeRangeEnd() {
      return timeRangeEnd;
    }

    /**
     * 知识库选择变量的可选知识库列表
     */
    @JsonProperty("datasetOptions")
    public List<Variant4VariantAppChatConfigVariablesItemDatasetOptionsItem> datasetOptions() {
      return datasetOptions;
    }

    /**
     * 变量在编辑器中的自定义输入配置
     */
    @JsonProperty("customInputConfig")
    public Variant4VariantAppChatConfigVariablesItemCustomInputConfig customInputConfig() {
      return customInputConfig;
    }

    /**
     * 变量输入组件类型
     * Allowed values: "input", "textarea", "numberInput", "select", "multipleSelect", "timePointSelect", "timeRangeSelect", "switch", "password", "file", "llmSelect", "datasetSelect", "custom", "internal".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 变量用途说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 选择类变量的可选项
     */
    @JsonProperty("list")
    public List<Variant4VariantAppChatConfigVariablesItemListItem> list() {
      return list;
    }

    /**
     * 已废弃：旧版枚举变量选项
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("enums")
    public List<Variant4VariantAppChatConfigVariablesItemEnumsItem> enums() {
      return enums;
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
   * 自动执行配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigAutoExecute {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("defaultPrompt")
    private String defaultPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigAutoExecute() {}

    /**
     * 是否在进入会话后自动触发应用执行
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 自动执行时注入的默认用户问题
     */
    @JsonProperty("defaultPrompt")
    public String defaultPrompt() {
      return defaultPrompt;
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
   * 问题引导配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigQuestionGuide {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("modelId")
    private String modelId;

    @Deprecated
    @JsonProperty("model")
    private String model;

    @JsonProperty("customPrompt")
    private String customPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigQuestionGuide() {}

    /**
     * 是否开启问题引导
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 生成问题引导时使用的模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 生成问题引导时使用的旧模型标识
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 生成问题引导时追加的自定义提示词
     */
    @JsonProperty("customPrompt")
    public String customPrompt() {
      return customPrompt;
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
   * 语音播报配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigTtsConfig {
    @JsonProperty("type")
    private String type;

    @JsonProperty("modelId")
    private String modelId;

    @Deprecated
    @JsonProperty("model")
    private String model;

    @JsonProperty("voice")
    private String voice;

    @JsonProperty("speed")
    private Double speed;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigTtsConfig() {}

    /**
     * 语音播报方式：关闭、浏览器播报或模型播报
     * Allowed values: "none", "web", "model".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 模型播报时使用的语音模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 模型播报时使用的语音模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 模型播报时使用的音色
     */
    @JsonProperty("voice")
    public String voice() {
      return voice;
    }

    /**
     * 语音播报速度
     */
    @JsonProperty("speed")
    public Double speed() {
      return speed;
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
   * 语音输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigWhisperConfig {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("autoSend")
    private Boolean autoSend;

    @JsonProperty("autoTTSResponse")
    private Boolean autoTtsResponse;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigWhisperConfig() {}

    /**
     * 是否开启语音输入识别
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 语音识别完成后是否自动发送问题
     */
    @JsonProperty("autoSend")
    public Boolean autoSend() {
      return autoSend;
    }

    /**
     * 语音输入后是否自动播报应用回复
     */
    @JsonProperty("autoTTSResponse")
    public Boolean autoTtsResponse() {
      return autoTtsResponse;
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
   * 定时触发配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigScheduledTriggerConfig {
    @JsonProperty("cronString")
    private String cronString;

    @JsonProperty("timezone")
    private String timezone;

    @JsonProperty("defaultPrompt")
    private String defaultPrompt;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigScheduledTriggerConfig() {}

    /**
     * 定时触发表达式
     */
    @JsonProperty("cronString")
    public String cronString() {
      return cronString;
    }

    /**
     * 定时触发使用的时区
     */
    @JsonProperty("timezone")
    public String timezone() {
      return timezone;
    }

    /**
     * 定时触发时注入的默认用户问题
     */
    @JsonProperty("defaultPrompt")
    public String defaultPrompt() {
      return defaultPrompt;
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
   * 对话输入引导配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigChatInputGuide {
    @JsonProperty("open")
    private Boolean open;

    @JsonProperty("customUrl")
    private String customUrl;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigChatInputGuide() {}

    /**
     * 是否开启对话输入引导
     */
    @JsonProperty("open")
    public Boolean open() {
      return open;
    }

    /**
     * 自定义输入引导页面地址
     */
    @JsonProperty("customUrl")
    public String customUrl() {
      return customUrl;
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
   * 对话文件选择配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfigFileSelectConfig {
    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("canSelectFile")
    private Boolean canSelectFile;

    @JsonProperty("customPdfParse")
    private Boolean customPdfParse;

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

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigFileSelectConfig() {}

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
     * 是否使用自定义 PDF 解析配置
     */
    @JsonProperty("customPdfParse")
    public Boolean customPdfParse() {
      return customPdfParse;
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
  public static final class Variant4VariantAppChatConfigEntryPointsItem {
    @JsonProperty("id")
    private String id;

    @JsonProperty("name")
    private String name;

    @JsonProperty("icon")
    private String icon;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfigEntryPointsItem() {}

    @JsonProperty("id")
    public String id() {
      return id;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("icon")
    public String icon() {
      return icon;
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
   * 聊天配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppChatConfig {
    @JsonProperty("welcomeText")
    private String welcomeText;

    @JsonProperty("welcomeConfig")
    private Variant4VariantAppChatConfigWelcomeConfig welcomeConfig;

    @JsonProperty("variables")
    private List<Variant4VariantAppChatConfigVariablesItem> variables;

    @JsonProperty("autoExecute")
    private Variant4VariantAppChatConfigAutoExecute autoExecute;

    @JsonProperty("questionGuide")
    private Variant4VariantAppChatConfigQuestionGuide questionGuide;

    @JsonProperty("ttsConfig")
    private Variant4VariantAppChatConfigTtsConfig ttsConfig;

    @JsonProperty("whisperConfig")
    private Variant4VariantAppChatConfigWhisperConfig whisperConfig;

    @JsonProperty("scheduledTriggerConfig")
    private Variant4VariantAppChatConfigScheduledTriggerConfig scheduledTriggerConfig;

    @JsonProperty("chatInputGuide")
    private Variant4VariantAppChatConfigChatInputGuide chatInputGuide;

    @JsonProperty("fileSelectConfig")
    private Variant4VariantAppChatConfigFileSelectConfig fileSelectConfig;

    @JsonProperty("entryPoints")
    private List<Variant4VariantAppChatConfigEntryPointsItem> entryPoints;

    @JsonProperty("instruction")
    private String instruction;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppChatConfig() {}

    /**
     * 新会话开始时展示给用户的欢迎语
     */
    @JsonProperty("welcomeText")
    public String welcomeText() {
      return welcomeText;
    }

    /**
     * 开场白配置
     */
    @JsonProperty("welcomeConfig")
    public Variant4VariantAppChatConfigWelcomeConfig welcomeConfig() {
      return welcomeConfig;
    }

    /**
     * 应用启动对话前需要用户填写的变量列表
     */
    @JsonProperty("variables")
    public List<Variant4VariantAppChatConfigVariablesItem> variables() {
      return variables;
    }

    /**
     * 自动执行配置
     */
    @JsonProperty("autoExecute")
    public Variant4VariantAppChatConfigAutoExecute autoExecute() {
      return autoExecute;
    }

    /**
     * 问题引导配置
     */
    @JsonProperty("questionGuide")
    public Variant4VariantAppChatConfigQuestionGuide questionGuide() {
      return questionGuide;
    }

    /**
     * 语音播报配置
     */
    @JsonProperty("ttsConfig")
    public Variant4VariantAppChatConfigTtsConfig ttsConfig() {
      return ttsConfig;
    }

    /**
     * 语音输入配置
     */
    @JsonProperty("whisperConfig")
    public Variant4VariantAppChatConfigWhisperConfig whisperConfig() {
      return whisperConfig;
    }

    /**
     * 定时触发配置
     */
    @JsonProperty("scheduledTriggerConfig")
    public Variant4VariantAppChatConfigScheduledTriggerConfig scheduledTriggerConfig() {
      return scheduledTriggerConfig;
    }

    /**
     * 对话输入引导配置
     */
    @JsonProperty("chatInputGuide")
    public Variant4VariantAppChatConfigChatInputGuide chatInputGuide() {
      return chatInputGuide;
    }

    /**
     * 对话文件选择配置
     */
    @JsonProperty("fileSelectConfig")
    public Variant4VariantAppChatConfigFileSelectConfig fileSelectConfig() {
      return fileSelectConfig;
    }

    /**
     * 应用对话页的功能入口列表
     */
    @JsonProperty("entryPoints")
    public List<Variant4VariantAppChatConfigEntryPointsItem> entryPoints() {
      return entryPoints;
    }

    /**
     * 应用对话页展示给用户的使用说明
     */
    @JsonProperty("instruction")
    public String instruction() {
      return instruction;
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
  public static final class Variant4VariantAppPluginInputsItemMarkListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private Double value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemMarkListItem() {}

    /**
     * 刻度展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 刻度值
     */
    @JsonProperty("value")
    public Double value() {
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
  public static final class Variant4VariantAppPluginInputsItemDatasetOptionsItemVectorModel {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemDatasetOptionsItemVectorModel() {}

    /**
     * 知识库绑定的向量模型 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 知识库使用的向量模型（兼容历史数据）
     */
    @JsonProperty("model")
    public String model() {
      return model;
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
  public static final class Variant4VariantAppPluginInputsItemDatasetOptionsItem {
    @JsonProperty("datasetId")
    private String datasetId;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("name")
    private String name;

    @JsonProperty("vectorModel")
    private Variant4VariantAppPluginInputsItemDatasetOptionsItemVectorModel vectorModel;

    @JsonProperty("error")
    private String error;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemDatasetOptionsItem() {}

    /**
     * 可选知识库 ID
     */
    @JsonProperty("datasetId")
    public String datasetId() {
      return datasetId;
    }

    /**
     * 可选知识库头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 可选知识库名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    @JsonProperty("vectorModel")
    public Variant4VariantAppPluginInputsItemDatasetOptionsItemVectorModel vectorModel() {
      return vectorModel;
    }

    @JsonProperty("error")
    public String error() {
      return error;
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
   * 变量在编辑器中的自定义输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItemCustomInputConfig {
    @JsonProperty("selectValueTypeList")
    private List<String> selectValueTypeList;

    @JsonProperty("showDefaultValue")
    private Boolean showDefaultValue;

    @JsonProperty("showDescription")
    private Boolean showDescription;

    @JsonProperty("hideBottomDivider")
    private Boolean hideBottomDivider;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemCustomInputConfig() {}

    /**
     * 自定义输入允许选择的数据类型列表
     */
    @JsonProperty("selectValueTypeList")
    public List<String> selectValueTypeList() {
      return selectValueTypeList;
    }

    /**
     * 是否在编辑器中展示默认值配置
     */
    @JsonProperty("showDefaultValue")
    public Boolean showDefaultValue() {
      return showDefaultValue;
    }

    /**
     * 是否在编辑器中展示字段说明配置
     */
    @JsonProperty("showDescription")
    public Boolean showDescription() {
      return showDescription;
    }

    /**
     * 是否隐藏变量编辑区域底部分割线
     */
    @JsonProperty("hideBottomDivider")
    public Boolean hideBottomDivider() {
      return hideBottomDivider;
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
   * Variant4VariantAppPluginInputsItemInputListItemValue Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItemInputListItemValueVariant1 {
    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemInputListItemValueVariant1() {}

    /**
     * 密钥明文值；服务端保存时会加密为 secret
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
   * Variant4VariantAppPluginInputsItemInputListItemValue Variant2 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItemInputListItemValueVariant2 {
    @JsonProperty("secret")
    private String secret;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemInputListItemValueVariant2() {}

    /**
     * 已加密或脱敏后的密钥值
     */
    @JsonProperty("secret")
    public String secret() {
      return secret;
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
   * 工作流变量引用，运行时解析后按目标类型校验。请求头必须为字符串，系统工具参数必须为标量；引用数组仅保留结构兼容，不放宽目标类型要求。
   */
  public static final class Variant4VariantAppPluginInputsItemInputListItemValueVariant3Ref {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public Variant4VariantAppPluginInputsItemInputListItemValueVariant3Ref(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static Variant4VariantAppPluginInputsItemInputListItemValueVariant3Ref fromJson(JsonNode rawJson) {
      return new Variant4VariantAppPluginInputsItemInputListItemValueVariant3Ref(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<List<Object>>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<List<Object>>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<List<Object>> list() {
      return asList().orElse(null);
    }
  }

  /**
   * Variant4VariantAppPluginInputsItemInputListItemValue Variant3 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItemInputListItemValueVariant3 {
    @JsonProperty("ref")
    private Variant4VariantAppPluginInputsItemInputListItemValueVariant3Ref ref;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemInputListItemValueVariant3() {}

    /**
     * 工作流变量引用，运行时解析后按目标类型校验。请求头必须为字符串，系统工具参数必须为标量；引用数组仅保留结构兼容，不放宽目标类型要求。
     */
    @JsonProperty("ref")
    public Variant4VariantAppPluginInputsItemInputListItemValueVariant3Ref ref() {
      return ref;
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

  public static final class Variant4VariantAppPluginInputsItemInputListItemValueVariant4Value {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public Variant4VariantAppPluginInputsItemInputListItemValueVariant4Value(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static Variant4VariantAppPluginInputsItemInputListItemValueVariant4Value fromJson(JsonNode rawJson) {
      return new Variant4VariantAppPluginInputsItemInputListItemValueVariant4Value(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isNumber() {
      return rawJson != null && rawJson.isNumber();
    }

    public Optional<Double> asNumber() {
      return isNumber() ? Optional.of(rawJson.asDouble()) : Optional.empty();
    }

    public boolean isBoolean() {
      return rawJson != null && rawJson.isBoolean();
    }

    public Optional<Boolean> asBoolean() {
      return isBoolean() ? Optional.of(rawJson.asBoolean()) : Optional.empty();
    }
  }

  /**
   * Variant4VariantAppPluginInputsItemInputListItemValue Variant4 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItemInputListItemValueVariant4 {
    @JsonProperty("value")
    private Variant4VariantAppPluginInputsItemInputListItemValueVariant4Value value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemInputListItemValueVariant4() {}

    @JsonProperty("value")
    public Variant4VariantAppPluginInputsItemInputListItemValueVariant4Value value() {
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
   * 输入配置默认值或密钥值
   */
  public static final class Variant4VariantAppPluginInputsItemInputListItemValue {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public Variant4VariantAppPluginInputsItemInputListItemValue(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static Variant4VariantAppPluginInputsItemInputListItemValue fromJson(JsonNode rawJson) {
      return new Variant4VariantAppPluginInputsItemInputListItemValue(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("value") && rawJson.path("value").isTextual();
    }

    public Optional<Variant4VariantAppPluginInputsItemInputListItemValueVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4VariantAppPluginInputsItemInputListItemValueVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject() && rawJson.has("secret");
    }

    public Optional<Variant4VariantAppPluginInputsItemInputListItemValueVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4VariantAppPluginInputsItemInputListItemValueVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant3() {
      return rawJson != null && rawJson.isObject() && rawJson.has("ref");
    }

    public Optional<Variant4VariantAppPluginInputsItemInputListItemValueVariant3> asVariant3() {
      if (!isVariant3()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4VariantAppPluginInputsItemInputListItemValueVariant3.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant4() {
      return rawJson != null && rawJson.isObject() && rawJson.has("value") && (rawJson.path("value").isNumber() || rawJson.path("value").isBoolean());
    }

    public Optional<Variant4VariantAppPluginInputsItemInputListItemValueVariant4> asVariant4() {
      if (!isVariant4()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, Variant4VariantAppPluginInputsItemInputListItemValueVariant4.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItemInputListItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemInputListItemListItem() {}

    /**
     * 配置项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 配置项实际值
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItemInputListItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("description")
    private String description;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("inputType")
    private String inputType;

    @JsonProperty("value")
    private Variant4VariantAppPluginInputsItemInputListItemValue value;

    @JsonProperty("list")
    private List<Variant4VariantAppPluginInputsItemInputListItemListItem> list;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemInputListItem() {}

    /**
     * 输入配置键名
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 输入配置展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 输入配置说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 输入配置占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 该输入配置是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 输入配置渲染组件类型
     * Allowed values: "input", "numberInput", "secret", "switch", "select".
     */
    @JsonProperty("inputType")
    public String inputType() {
      return inputType;
    }

    /**
     * 输入配置默认值或密钥值
     */
    @JsonProperty("value")
    public Variant4VariantAppPluginInputsItemInputListItemValue value() {
      return value;
    }

    /**
     * 选择类输入配置的可选项
     */
    @JsonProperty("list")
    public List<Variant4VariantAppPluginInputsItemInputListItemListItem> list() {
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
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItemListItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    @JsonProperty("icon")
    private String icon;

    @JsonProperty("description")
    private String description;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemListItem() {}

    /**
     * 变量选项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量选项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 变量选项图标
     */
    @JsonProperty("icon")
    public String icon() {
      return icon;
    }

    /**
     * 变量选项说明
     */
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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItemEnumsItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("label")
    private String label;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItemEnumsItem() {}

    /**
     * 枚举项实际值
     */
    @JsonProperty("value")
    public String value() {
      return value;
    }

    /**
     * 枚举项展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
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
   * 工作流节点输入配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantAppPluginInputsItem {
    @JsonProperty("key")
    private String key;

    @JsonProperty("label")
    private String label;

    @JsonProperty("valueType")
    private String valueType;

    @JsonProperty("required")
    private Boolean required;

    @JsonProperty("defaultValue")
    private Object defaultValue;

    @JsonProperty("referencePlaceholder")
    private String referencePlaceholder;

    @JsonProperty("isRichText")
    private Boolean isRichText;

    @JsonProperty("placeholder")
    private String placeholder;

    @JsonProperty("maxLength")
    private Long maxLength;

    @JsonProperty("minLength")
    private Long minLength;

    @JsonProperty("markList")
    private List<Variant4VariantAppPluginInputsItemMarkListItem> markList;

    @JsonProperty("step")
    private Double step;

    @JsonProperty("max")
    private Double max;

    @JsonProperty("min")
    private Double min;

    @JsonProperty("precision")
    private Double precision;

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

    @JsonProperty("canLocalUpload")
    private Boolean canLocalUpload;

    @JsonProperty("canUrlUpload")
    private Boolean canUrlUpload;

    @JsonProperty("maxFiles")
    private Long maxFiles;

    @JsonProperty("timeGranularity")
    private String timeGranularity;

    @JsonProperty("timeRangeStart")
    private String timeRangeStart;

    @JsonProperty("timeRangeEnd")
    private String timeRangeEnd;

    @JsonProperty("datasetOptions")
    private List<Variant4VariantAppPluginInputsItemDatasetOptionsItem> datasetOptions;

    @JsonProperty("customInputConfig")
    private Variant4VariantAppPluginInputsItemCustomInputConfig customInputConfig;

    @JsonProperty("selectedType")
    private String selectedType;

    @JsonProperty("renderTypeList")
    private List<String> renderTypeList;

    @JsonProperty("valueDesc")
    private String valueDesc;

    @JsonProperty("value")
    private Object value;

    @JsonProperty("debugLabel")
    private String debugLabel;

    @JsonProperty("description")
    private String description;

    @JsonProperty("toolDescription")
    private String toolDescription;

    @JsonProperty("defaultToAgentGenerated")
    private Boolean defaultToAgentGenerated;

    @JsonProperty("canAgentGenerated")
    private Boolean canAgentGenerated;

    @JsonProperty("customJsonSchema")
    private Map<String, Object> customJsonSchema;

    @JsonProperty("enum")
    private String enum_;

    @JsonProperty("inputList")
    private List<Variant4VariantAppPluginInputsItemInputListItem> inputList;

    @JsonProperty("canEdit")
    private Boolean canEdit;

    @JsonProperty("isPro")
    private Boolean isPro;

    @JsonProperty("isToolOutput")
    private Boolean isToolOutput;

    @JsonProperty("deprecated")
    private Boolean deprecated;

    @JsonProperty("list")
    private List<Variant4VariantAppPluginInputsItemListItem> list;

    @Deprecated
    @JsonProperty("enums")
    private List<Variant4VariantAppPluginInputsItemEnumsItem> enums;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantAppPluginInputsItem() {}

    /**
     * 变量键名，用于在提示词或工作流中引用该输入
     */
    @JsonProperty("key")
    public String key() {
      return key;
    }

    /**
     * 变量展示名称
     */
    @JsonProperty("label")
    public String label() {
      return label;
    }

    /**
     * 变量值的数据类型
     * Allowed values: "string", "number", "boolean", "object", "arrayString", "arrayNumber", "arrayBoolean", "arrayObject", "arrayAny", "any", "chatHistory", "datasetQuote", "dynamic", "selectDataset", "selectApp".
     */
    @JsonProperty("valueType")
    public String valueType() {
      return valueType;
    }

    /**
     * 该变量是否必填
     */
    @JsonProperty("required")
    public Boolean required() {
      return required;
    }

    /**
     * 变量默认值
     */
    @JsonProperty("defaultValue")
    public Object defaultValue() {
      return defaultValue;
    }

    /**
     * 引用变量时展示的占位提示
     */
    @JsonProperty("referencePlaceholder")
    public String referencePlaceholder() {
      return referencePlaceholder;
    }

    /**
     * 是否使用富文本编辑器输入
     */
    @JsonProperty("isRichText")
    public Boolean isRichText() {
      return isRichText;
    }

    /**
     * 变量输入框占位提示
     */
    @JsonProperty("placeholder")
    public String placeholder() {
      return placeholder;
    }

    /**
     * 文本变量最大输入长度
     */
    @JsonProperty("maxLength")
    public Long maxLength() {
      return maxLength;
    }

    /**
     * 文本变量最小输入长度
     */
    @JsonProperty("minLength")
    public Long minLength() {
      return minLength;
    }

    /**
     * 数值滑块变量的刻度配置
     */
    @JsonProperty("markList")
    public List<Variant4VariantAppPluginInputsItemMarkListItem> markList() {
      return markList;
    }

    /**
     * 数值变量步进值
     */
    @JsonProperty("step")
    public Double step() {
      return step;
    }

    /**
     * 数值变量最大值
     */
    @JsonProperty("max")
    public Double max() {
      return max;
    }

    /**
     * 数值变量最小值
     */
    @JsonProperty("min")
    public Double min() {
      return min;
    }

    /**
     * 数值变量小数精度
     */
    @JsonProperty("precision")
    public Double precision() {
      return precision;
    }

    /**
     * 该变量是否允许选择普通文件
     */
    @JsonProperty("canSelectFile")
    public Boolean canSelectFile() {
      return canSelectFile;
    }

    /**
     * 该变量是否允许选择图片
     */
    @JsonProperty("canSelectImg")
    public Boolean canSelectImg() {
      return canSelectImg;
    }

    /**
     * 该变量是否允许选择视频
     */
    @JsonProperty("canSelectVideo")
    public Boolean canSelectVideo() {
      return canSelectVideo;
    }

    /**
     * 该变量是否允许选择音频
     */
    @JsonProperty("canSelectAudio")
    public Boolean canSelectAudio() {
      return canSelectAudio;
    }

    /**
     * 该变量是否允许选择自定义扩展名文件
     */
    @JsonProperty("canSelectCustomFileExtension")
    public Boolean canSelectCustomFileExtension() {
      return canSelectCustomFileExtension;
    }

    /**
     * 该变量允许选择的自定义文件扩展名列表
     */
    @JsonProperty("customFileExtensionList")
    public List<String> customFileExtensionList() {
      return customFileExtensionList;
    }

    /**
     * 该变量是否允许从本地上传文件
     */
    @JsonProperty("canLocalUpload")
    public Boolean canLocalUpload() {
      return canLocalUpload;
    }

    /**
     * 该变量是否允许通过 URL 引入文件
     */
    @JsonProperty("canUrlUpload")
    public Boolean canUrlUpload() {
      return canUrlUpload;
    }

    /**
     * 该变量允许选择的最大文件数量
     */
    @JsonProperty("maxFiles")
    public Long maxFiles() {
      return maxFiles;
    }

    /**
     * 时间变量的选择粒度
     * Allowed values: "day", "hour", "minute", "second".
     */
    @JsonProperty("timeGranularity")
    public String timeGranularity() {
      return timeGranularity;
    }

    /**
     * 时间范围变量的起始时间
     */
    @JsonProperty("timeRangeStart")
    public String timeRangeStart() {
      return timeRangeStart;
    }

    /**
     * 时间范围变量的结束时间
     */
    @JsonProperty("timeRangeEnd")
    public String timeRangeEnd() {
      return timeRangeEnd;
    }

    /**
     * 知识库选择变量的可选知识库列表
     */
    @JsonProperty("datasetOptions")
    public List<Variant4VariantAppPluginInputsItemDatasetOptionsItem> datasetOptions() {
      return datasetOptions;
    }

    /**
     * 变量在编辑器中的自定义输入配置
     */
    @JsonProperty("customInputConfig")
    public Variant4VariantAppPluginInputsItemCustomInputConfig customInputConfig() {
      return customInputConfig;
    }

    /**
     * 多类型输入当前选中的渲染组件类型
     * Allowed values: "reference", "input", "textarea", "numberInput", "switch", "select", "multipleSelect", "JSONEditor", "addInputParam", "customVariable", "selectApp", "selectLLMModel", "settingLLMModel", "selectDataset", "selectDatasetParamsModal", "settingDatasetQuotePrompt", "hidden", "custom", "selectSkill", "selectTool", "fileSelect", "timePointSelect", "timeRangeSelect", "password", "datasetTagFilter", "off", "agentGenerated".
     */
    @JsonProperty("selectedType")
    public String selectedType() {
      return selectedType;
    }

    /**
     * 该输入在编辑器中允许使用的渲染组件类型
     */
    @JsonProperty("renderTypeList")
    public List<String> renderTypeList() {
      return renderTypeList;
    }

    /**
     * 输入值说明，通常用于展示引用值含义
     */
    @JsonProperty("valueDesc")
    public String valueDesc() {
      return valueDesc;
    }

    /**
     * 节点输入当前值
     */
    @JsonProperty("value")
    public Object value() {
      return value;
    }

    /**
     * 调试模式下展示的输入名称
     */
    @JsonProperty("debugLabel")
    public String debugLabel() {
      return debugLabel;
    }

    /**
     * 节点输入说明
     */
    @JsonProperty("description")
    public String description() {
      return description;
    }

    /**
     * 作为工具调用参数时的语义说明
     */
    @JsonProperty("toolDescription")
    public String toolDescription() {
      return toolDescription;
    }

    /**
     * 工具输入缺少保存选择时，是否默认由 Agent 生成
     */
    @JsonProperty("defaultToAgentGenerated")
    public Boolean defaultToAgentGenerated() {
      return defaultToAgentGenerated;
    }

    /**
     * 该输入是否允许由 Agent 生成；未设置时按输入组件类型判断
     */
    @JsonProperty("canAgentGenerated")
    public Boolean canAgentGenerated() {
      return canAgentGenerated;
    }

    /**
     * 工具参数自定义 JSON Schema 的 property 定义
     */
    @JsonProperty("customJsonSchema")
    public Map<String, Object> customJsonSchema() {
      return customJsonSchema;
    }

    /**
     * 已废弃：旧版枚举配置
     */
    @JsonProperty("enum")
    public String enum_() {
      return enum_;
    }

    /**
     * 系统输入配置项列表
     */
    @JsonProperty("inputList")
    public List<Variant4VariantAppPluginInputsItemInputListItem> inputList() {
      return inputList;
    }

    /**
     * 该输入是否允许在编辑器中修改
     */
    @JsonProperty("canEdit")
    public Boolean canEdit() {
      return canEdit;
    }

    /**
     * 该输入是否为商业版能力
     */
    @JsonProperty("isPro")
    public Boolean isPro() {
      return isPro;
    }

    /**
     * 该输入是否来自工具输出
     */
    @JsonProperty("isToolOutput")
    public Boolean isToolOutput() {
      return isToolOutput;
    }

    /**
     * 该输入是否已废弃
     */
    @JsonProperty("deprecated")
    public Boolean deprecated() {
      return deprecated;
    }

    /**
     * 选择类变量的可选项
     */
    @JsonProperty("list")
    public List<Variant4VariantAppPluginInputsItemListItem> list() {
      return list;
    }

    /**
     * 已废弃：旧版枚举变量选项
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("enums")
    public List<Variant4VariantAppPluginInputsItemEnumsItem> enums() {
      return enums;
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
   * 应用配置
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4VariantApp {
    @JsonProperty("chatConfig")
    private Variant4VariantAppChatConfig chatConfig;

    @JsonProperty("chatModels")
    private List<String> chatModels;

    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("intro")
    private String intro;

    @JsonProperty("canUse")
    private Boolean canUse;

    @JsonProperty("type")
    private String type;

    @JsonProperty("pluginInputs")
    private List<Variant4VariantAppPluginInputsItem> pluginInputs;

    @JsonProperty("useAgentSandbox")
    private Boolean useAgentSandbox;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4VariantApp() {}

    /**
     * 聊天配置
     */
    @JsonProperty("chatConfig")
    public Variant4VariantAppChatConfig chatConfig() {
      return chatConfig;
    }

    /**
     * 聊天模型
     */
    @JsonProperty("chatModels")
    public List<String> chatModels() {
      return chatModels;
    }

    /**
     * 应用名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 应用头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 应用简介
     */
    @JsonProperty("intro")
    public String intro() {
      return intro;
    }

    /**
     * 是否可用
     */
    @JsonProperty("canUse")
    public Boolean canUse() {
      return canUse;
    }

    /**
     * 应用类型
     * Allowed values: "folder", "toolFolder", "simple", "chatAgent", "advanced", "plugin", "toolSet", "httpToolSet", "hidden", "tool", "httpPlugin".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 插件输入
     */
    @JsonProperty("pluginInputs")
    public List<Variant4VariantAppPluginInputsItem> pluginInputs() {
      return pluginInputs;
    }

    /**
     * 是否使用虚拟机
     */
    @JsonProperty("useAgentSandbox")
    public Boolean useAgentSandbox() {
      return useAgentSandbox;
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
   * ChatInitRes Variant4 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class Variant4Variant {
    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("userAvatar")
    private String userAvatar;

    @JsonProperty("title")
    private String title;

    @JsonProperty("variables")
    private Map<String, Object> variables;

    @JsonProperty("chatGenerateStatus")
    private Long chatGenerateStatus;

    @JsonProperty("hasBeenRead")
    private Boolean hasBeenRead;

    @JsonProperty("activeInterrupts")
    private List<Variant4VariantActiveInterruptsItem> activeInterrupts;

    @JsonProperty("app")
    private Variant4VariantApp app;

    @JsonProperty("skillId")
    private String skillId;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private Variant4Variant() {}

    /**
     * 会话ID
     */
    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    /**
     * 用户头像
     */
    @JsonProperty("userAvatar")
    public String userAvatar() {
      return userAvatar;
    }

    /**
     * 对话标题
     */
    @JsonProperty("title")
    public String title() {
      return title;
    }

    /**
     * 全局变量值
     */
    @JsonProperty("variables")
    public Map<String, Object> variables() {
      return variables;
    }

    /**
     * 由 Redis 生成租约计算的运行状态：0=generating（生成中），1=done（空闲）
     * Allowed values: 0, 1.
     */
    @JsonProperty("chatGenerateStatus")
    public Long chatGenerateStatus() {
      return chatGenerateStatus;
    }

    /**
     * 是否已读
     */
    @JsonProperty("hasBeenRead")
    public Boolean hasBeenRead() {
      return hasBeenRead;
    }

    /**
     * 当前会话待处理的活跃交互卡片列表（由服务端断点与运行态权威投影）
     */
    @JsonProperty("activeInterrupts")
    public List<Variant4VariantActiveInterruptsItem> activeInterrupts() {
      return activeInterrupts;
    }

    /**
     * 应用配置
     */
    @JsonProperty("app")
    public Variant4VariantApp app() {
      return app;
    }

    /**
     * Skill Edit 调试 ID，仅 Skill Edit 会话返回
     */
    @JsonProperty("skillId")
    public String skillId() {
      return skillId;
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
