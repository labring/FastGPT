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
 * ChatRecordsGetResponseDataResItem item returned by chat.records.getResponseData.
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ChatRecordsGetResponseDataResItem {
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
  private ChatRecordsGetResponseDataResItemError error;

  @JsonProperty("errorText")
  private String errorText;

  @JsonProperty("errorCaptured")
  private Boolean errorCaptured;

  @JsonProperty("isToolCall")
  private Boolean isToolCall;

  @JsonProperty("moderationRecords")
  private List<ChatRecordsGetResponseDataResItemModerationRecordsItem> moderationRecords;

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
  private List<ChatRecordsGetResponseDataResItemQuoteListItem> quoteList;

  @JsonProperty("reasoningText")
  private String reasoningText;

  @Deprecated
  @JsonProperty("historyPreview")
  private List<ChatRecordsGetResponseDataResItemHistoryPreviewItem> historyPreview;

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
  private List<ChatRecordsGetResponseDataResItemRetrievalResultsItem> retrievalResults;

  @JsonProperty("concatLength")
  private Double concatLength;

  @JsonProperty("cqList")
  private List<ChatRecordsGetResponseDataResItemCqListItem> cqList;

  @JsonProperty("cqResult")
  private String cqResult;

  @JsonProperty("extractDescription")
  private String extractDescription;

  @JsonProperty("extractResult")
  private Map<String, Object> extractResult;

  @JsonProperty("params")
  private Map<String, Object> params;

  @JsonProperty("body")
  private ChatRecordsGetResponseDataResItemBody body;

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
  private ChatRecordsGetResponseDataResItemCompressTextAgent compressTextAgent;

  @JsonProperty("codeLog")
  private String codeLog;

  @JsonProperty("readFilesResult")
  private String readFilesResult;

  @JsonProperty("readFiles")
  private List<ChatRecordsGetResponseDataResItemReadFilesItem> readFiles;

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

  private ChatRecordsGetResponseDataResItem() {}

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
  public ChatRecordsGetResponseDataResItemError error() {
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
  public List<ChatRecordsGetResponseDataResItemModerationRecordsItem> moderationRecords() {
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
  public List<ChatRecordsGetResponseDataResItemQuoteListItem> quoteList() {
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
  public List<ChatRecordsGetResponseDataResItemHistoryPreviewItem> historyPreview() {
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
  public List<ChatRecordsGetResponseDataResItemRetrievalResultsItem> retrievalResults() {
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
  public List<ChatRecordsGetResponseDataResItemCqListItem> cqList() {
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
  public ChatRecordsGetResponseDataResItemBody body() {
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
  public ChatRecordsGetResponseDataResItemCompressTextAgent compressTextAgent() {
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
  public List<ChatRecordsGetResponseDataResItemReadFilesItem> readFiles() {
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

  /**
   * 错误信息
   */
  public static final class ChatRecordsGetResponseDataResItemError {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsGetResponseDataResItemError(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsGetResponseDataResItemError fromJson(JsonNode rawJson) {
      return new ChatRecordsGetResponseDataResItemError(rawJson);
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
  public static final class ChatRecordsGetResponseDataResItemModerationRecordsItemHitsItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("providerLabel")
    private String providerLabel;

    @JsonProperty("score")
    private Double score;

    @JsonProperty("keywords")
    private List<String> keywords;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemModerationRecordsItemHitsItem() {}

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
  public static final class ChatRecordsGetResponseDataResItemModerationRecordsItem {
    @JsonProperty("stage")
    private String stage;

    @JsonProperty("targetField")
    private String targetField;

    @JsonProperty("verdict")
    private String verdict;

    @JsonProperty("actionTaken")
    private String actionTaken;

    @JsonProperty("hits")
    private List<ChatRecordsGetResponseDataResItemModerationRecordsItemHitsItem> hits;

    @JsonProperty("keywords")
    private List<String> keywords;

    @JsonProperty("content")
    private String content;

    @JsonProperty("errorMessage")
    private String errorMessage;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemModerationRecordsItem() {}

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
    public List<ChatRecordsGetResponseDataResItemModerationRecordsItemHitsItem> hits() {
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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant1ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant1ScoreItem() {}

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
   * ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSource() {}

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
    public ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSourceCapabilities capabilities() {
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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant1 {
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

    private List<ChatRecordsGetResponseDataResItemQuoteListItemVariant1ScoreItem> score;

    private Double legacyScore;

    @JsonProperty("metadata")
    private Map<String, Object> metadata;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("synonymMappings")
    private Map<String, String> synonymMappings;

    @JsonProperty("externalSource")
    private ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSource externalSource;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant1() {}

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
    public List<ChatRecordsGetResponseDataResItemQuoteListItemVariant1ScoreItem> score() {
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
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsGetResponseDataResItemQuoteListItemVariant1ScoreItem>>() {}.getType());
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
    public ChatRecordsGetResponseDataResItemQuoteListItemVariant1ExternalSource externalSource() {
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
   * ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSource() {}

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
    public ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSourceCapabilities capabilities() {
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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant2Metadata {
    @JsonProperty("startSeconds")
    private Double startSeconds;

    @JsonProperty("endSeconds")
    private Double endSeconds;

    @JsonProperty("title")
    private String title;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2Metadata() {}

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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant2ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2ScoreItem() {}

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
  public static final class ChatRecordsGetResponseDataResItemQuoteListItemVariant2 {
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
    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSource externalSource;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("q")
    private String q;

    @JsonProperty("metadata")
    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2Metadata metadata;

    private List<ChatRecordsGetResponseDataResItemQuoteListItemVariant2ScoreItem> score;

    private Double legacyScore;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemQuoteListItemVariant2() {}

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
    public ChatRecordsGetResponseDataResItemQuoteListItemVariant2ExternalSource externalSource() {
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
    public ChatRecordsGetResponseDataResItemQuoteListItemVariant2Metadata metadata() {
      return metadata;
    }

    /**
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsGetResponseDataResItemQuoteListItemVariant2ScoreItem> score() {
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
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsGetResponseDataResItemQuoteListItemVariant2ScoreItem>>() {}.getType());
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

  public static final class ChatRecordsGetResponseDataResItemQuoteListItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsGetResponseDataResItemQuoteListItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsGetResponseDataResItemQuoteListItem fromJson(JsonNode rawJson) {
      return new ChatRecordsGetResponseDataResItemQuoteListItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("q");
    }

    public Optional<ChatRecordsGetResponseDataResItemQuoteListItemVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsGetResponseDataResItemQuoteListItemVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsGetResponseDataResItemQuoteListItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsGetResponseDataResItemQuoteListItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsGetResponseDataResItemHistoryPreviewItem {
    @JsonProperty("obj")
    private String obj;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemHistoryPreviewItem() {}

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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ScoreItem() {}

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
   * ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSource() {}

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
    public ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSourceCapabilities capabilities() {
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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1 {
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

    private List<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ScoreItem> score;

    private Double legacyScore;

    @JsonProperty("metadata")
    private Map<String, Object> metadata;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("synonymMappings")
    private Map<String, String> synonymMappings;

    @JsonProperty("externalSource")
    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSource externalSource;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1() {}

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
    public List<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ScoreItem> score() {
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
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ScoreItem>>() {}.getType());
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
    public ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1ExternalSource externalSource() {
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
   * ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginName Variant1 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginNameVariant1 {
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

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginNameVariant1() {}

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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginName {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginName(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginName fromJson(JsonNode rawJson) {
      return new ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginName(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginNameVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginNameVariant1.class));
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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourceCapabilities {
    @JsonProperty("getChunks")
    private Boolean getChunks;

    @JsonProperty("getDocument")
    private Boolean getDocument;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourceCapabilities() {}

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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSource {
    @JsonProperty("documentId")
    private String documentId;

    @JsonProperty("chunkId")
    private String chunkId;

    @JsonProperty("sourceUrl")
    private String sourceUrl;

    @JsonProperty("pluginName")
    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginName pluginName;

    @JsonProperty("capabilities")
    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourceCapabilities capabilities;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSource() {}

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
    public ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourcePluginName pluginName() {
      return pluginName;
    }

    @JsonProperty("capabilities")
    public ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSourceCapabilities capabilities() {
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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2Metadata {
    @JsonProperty("startSeconds")
    private Double startSeconds;

    @JsonProperty("endSeconds")
    private Double endSeconds;

    @JsonProperty("title")
    private String title;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2Metadata() {}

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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ScoreItem {
    @JsonProperty("type")
    private String type;

    @JsonProperty("value")
    private Double value;

    @JsonProperty("index")
    private Double index;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ScoreItem() {}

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
  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2 {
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
    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSource externalSource;

    @JsonProperty("retrievalRank")
    private Double retrievalRank;

    @JsonProperty("q")
    private String q;

    @JsonProperty("metadata")
    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2Metadata metadata;

    private List<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ScoreItem> score;

    private Double legacyScore;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2() {}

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
    public ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ExternalSource externalSource() {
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
    public ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2Metadata metadata() {
      return metadata;
    }

    /**
     * 评分列表（兼容历史数值评分）
     */
    @JsonIgnore
    public List<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ScoreItem> score() {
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
          this.score = JsonCodec.treeToValue(value, new TypeReference<List<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2ScoreItem>>() {}.getType());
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

  public static final class ChatRecordsGetResponseDataResItemRetrievalResultsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsGetResponseDataResItemRetrievalResultsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsGetResponseDataResItemRetrievalResultsItem fromJson(JsonNode rawJson) {
      return new ChatRecordsGetResponseDataResItemRetrievalResultsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isVariant1() {
      return rawJson != null && rawJson.isObject() && rawJson.has("q");
    }

    public Optional<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1> asVariant1() {
      if (!isVariant1()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant1.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ChatRecordsGetResponseDataResItemRetrievalResultsItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 分类问题Agent项
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ChatRecordsGetResponseDataResItemCqListItem {
    @JsonProperty("value")
    private String value;

    @JsonProperty("key")
    private String key;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemCqListItem() {}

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
  public static final class ChatRecordsGetResponseDataResItemBody {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ChatRecordsGetResponseDataResItemBody(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ChatRecordsGetResponseDataResItemBody fromJson(JsonNode rawJson) {
      return new ChatRecordsGetResponseDataResItemBody(rawJson);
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
  public static final class ChatRecordsGetResponseDataResItemCompressTextAgent {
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

    private ChatRecordsGetResponseDataResItemCompressTextAgent() {}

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
  public static final class ChatRecordsGetResponseDataResItemReadFilesItem {
    @JsonProperty("url")
    private String url;

    @JsonProperty("name")
    private String name;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ChatRecordsGetResponseDataResItemReadFilesItem() {}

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
}
