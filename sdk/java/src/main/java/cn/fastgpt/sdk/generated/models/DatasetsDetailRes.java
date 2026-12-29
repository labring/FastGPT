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
 * DatasetsDetailRes represents the response payload for {@code datasets.detail} (GET /core/dataset/detail).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsDetailRes {
  @JsonProperty("_id")
  private String id_;

  @JsonProperty("parentId")
  private String parentId;

  @Deprecated
  @JsonProperty("userId")
  private String userId;

  @JsonProperty("teamId")
  private String teamId;

  @JsonProperty("tmbId")
  private String tmbId;

  @JsonProperty("updateTime")
  private String updateTime;

  @JsonProperty("inheritPermission")
  private Boolean inheritPermission;

  @JsonProperty("collectionPermissionTask")
  private DatasetsDetailResCollectionPermissionTask collectionPermissionTask;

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

  @JsonProperty("websiteConfig")
  private DatasetsDetailResWebsiteConfig websiteConfig;

  @JsonProperty("chunkSettings")
  private DatasetsDetailResChunkSettings chunkSettings;

  @JsonProperty("sangforFileParseConfig")
  private DatasetsDetailResSangforFileParseConfig sangforFileParseConfig;

  @JsonProperty("apiDatasetServer")
  private DatasetsDetailResApiDatasetServer apiDatasetServer;

  @JsonProperty("externalDatasetConfig")
  private DatasetsDetailResExternalDatasetConfig externalDatasetConfig;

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
  private DatasetsDetailResApiServer apiServer;

  @Deprecated
  @JsonProperty("feishuServer")
  private DatasetsDetailResFeishuServer feishuServer;

  @Deprecated
  @JsonProperty("yuqueServer")
  private DatasetsDetailResYuqueServer yuqueServer;

  @Deprecated
  @JsonProperty("dingtalkServer")
  private DatasetsDetailResDingtalkServer dingtalkServer;

  @JsonProperty("status")
  private String status;

  @JsonProperty("hasTrainingTask")
  private Boolean hasTrainingTask;

  @JsonProperty("errorMsg")
  private String errorMsg;

  @JsonProperty("permissionSyncStatus")
  private String permissionSyncStatus;

  @JsonProperty("permissionSyncErrorMsg")
  private String permissionSyncErrorMsg;

  @JsonProperty("vectorModel")
  private DatasetsDetailResVectorModel vectorModel;

  @JsonProperty("agentModel")
  private DatasetsDetailResAgentModel agentModel;

  @JsonProperty("vlmModel")
  private DatasetsDetailResVlmModel vlmModel;

  @JsonProperty("audioModel")
  private DatasetsDetailResAudioModel audioModel;

  @JsonProperty("videoModel")
  private DatasetsDetailResVideoModel videoModel;

  @JsonProperty("externalDatasetMeta")
  private DatasetsDetailResExternalDatasetMeta externalDatasetMeta;

  @JsonProperty("permission")
  private DatasetsDetailResPermission permission;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsDetailRes() {}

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
  public DatasetsDetailResCollectionPermissionTask collectionPermissionTask() {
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
   * 网站配置
   */
  @JsonProperty("websiteConfig")
  public DatasetsDetailResWebsiteConfig websiteConfig() {
    return websiteConfig;
  }

  /**
   * 分块配置
   */
  @JsonProperty("chunkSettings")
  public DatasetsDetailResChunkSettings chunkSettings() {
    return chunkSettings;
  }

  /**
   * 外部文档解析配置
   */
  @JsonProperty("sangforFileParseConfig")
  public DatasetsDetailResSangforFileParseConfig sangforFileParseConfig() {
    return sangforFileParseConfig;
  }

  /**
   * API 服务器配置
   */
  @JsonProperty("apiDatasetServer")
  public DatasetsDetailResApiDatasetServer apiDatasetServer() {
    return apiDatasetServer;
  }

  /**
   * 第三方只读知识库插件配置
   */
  @JsonProperty("externalDatasetConfig")
  public DatasetsDetailResExternalDatasetConfig externalDatasetConfig() {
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
  public DatasetsDetailResApiServer apiServer() {
    return apiServer;
  }

  /**
   * 飞书服务器配置
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("feishuServer")
  public DatasetsDetailResFeishuServer feishuServer() {
    return feishuServer;
  }

  /**
   * 语雀服务器配置
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("yuqueServer")
  public DatasetsDetailResYuqueServer yuqueServer() {
    return yuqueServer;
  }

  /**
   * 钉钉知识库配置
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("dingtalkServer")
  public DatasetsDetailResDingtalkServer dingtalkServer() {
    return dingtalkServer;
  }

  /**
   * 状态
   * Allowed values: "active", "syncing", "waiting", "error", "unknown".
   */
  @JsonProperty("status")
  public String status() {
    return status;
  }

  /**
   * 是否存在普通训练任务或待处理、处理中、失败的索引/同义词重建数据
   */
  @JsonProperty("hasTrainingTask")
  public Boolean hasTrainingTask() {
    return hasTrainingTask;
  }

  /**
   * 错误信息
   */
  @JsonProperty("errorMsg")
  public String errorMsg() {
    return errorMsg;
  }

  /**
   * 外部文件权限同步状态；仅在 permissionSync 开启时返回
   * Allowed values: "active", "syncing", "waiting", "error", "unknown".
   */
  @JsonProperty("permissionSyncStatus")
  public String permissionSyncStatus() {
    return permissionSyncStatus;
  }

  /**
   * 外部文件权限同步失败信息
   */
  @JsonProperty("permissionSyncErrorMsg")
  public String permissionSyncErrorMsg() {
    return permissionSyncErrorMsg;
  }

  /**
   * 向量模型；模型已删除时为空，已停用模型仍返回展示数据
   */
  @JsonProperty("vectorModel")
  public DatasetsDetailResVectorModel vectorModel() {
    return vectorModel;
  }

  /**
   * AI 模型；模型已删除时为空，已停用模型仍返回展示数据
   */
  @JsonProperty("agentModel")
  public DatasetsDetailResAgentModel agentModel() {
    return agentModel;
  }

  /**
   * 视觉语言模型
   */
  @JsonProperty("vlmModel")
  public DatasetsDetailResVlmModel vlmModel() {
    return vlmModel;
  }

  /**
   * 音频理解模型
   */
  @JsonProperty("audioModel")
  public DatasetsDetailResAudioModel audioModel() {
    return audioModel;
  }

  /**
   * 视频理解模型
   */
  @JsonProperty("videoModel")
  public DatasetsDetailResVideoModel videoModel() {
    return videoModel;
  }

  /**
   * 第三方知识库关联插件的实时可用状态与能力声明
   */
  @JsonProperty("externalDatasetMeta")
  public DatasetsDetailResExternalDatasetMeta externalDatasetMeta() {
    return externalDatasetMeta;
  }

  /**
   * 权限对象序列化后的 JSON 结构
   */
  @JsonProperty("permission")
  public DatasetsDetailResPermission permission() {
    return permission;
  }

  @JsonAnySetter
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
   * 文档权限切换中，仅公开方向
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResCollectionPermissionTask {
    @JsonProperty("enable")
    private Boolean enable;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResCollectionPermissionTask() {}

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
  public static final class DatasetsDetailResWebsiteConfig {
    @JsonProperty("url")
    private String url;

    @JsonProperty("selector")
    private String selector;

    @JsonProperty("saveUrlPrefix")
    private String saveUrlPrefix;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResWebsiteConfig() {}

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
  public static final class DatasetsDetailResChunkSettings {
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

    private DatasetsDetailResChunkSettings() {}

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
  public static final class DatasetsDetailResSangforFileParseConfig {
    @JsonProperty("keep_header_footer")
    private Boolean keepHeaderFooter;

    @JsonProperty("keep_appendix")
    private Boolean keepAppendix;

    @JsonProperty("image_analysis")
    private Boolean imageAnalysis;

    @JsonProperty("chart_analysis")
    private Boolean chartAnalysis;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResSangforFileParseConfig() {}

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
  public static final class DatasetsDetailResApiDatasetServerApiServer {
    @JsonProperty("baseUrl")
    private String baseUrl;

    @JsonProperty("authorization")
    private String authorization;

    @JsonProperty("basePath")
    private String basePath;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResApiDatasetServerApiServer() {}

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
  public static final class DatasetsDetailResApiDatasetServerFeishuServer {
    @JsonProperty("appId")
    private String appId;

    @JsonProperty("appSecret")
    private String appSecret;

    @JsonProperty("folderToken")
    private String folderToken;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResApiDatasetServerFeishuServer() {}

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
  public static final class DatasetsDetailResApiDatasetServerYuqueServer {
    @JsonProperty("userId")
    private String userId;

    @JsonProperty("token")
    private String token;

    @JsonProperty("basePath")
    private String basePath;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResApiDatasetServerYuqueServer() {}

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
  public static final class DatasetsDetailResApiDatasetServerDingtalkServer {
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

    private DatasetsDetailResApiDatasetServerDingtalkServer() {}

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
  public static final class DatasetsDetailResApiDatasetServer {
    @JsonProperty("apiServer")
    private DatasetsDetailResApiDatasetServerApiServer apiServer;

    @JsonProperty("feishuServer")
    private DatasetsDetailResApiDatasetServerFeishuServer feishuServer;

    @JsonProperty("yuqueServer")
    private DatasetsDetailResApiDatasetServerYuqueServer yuqueServer;

    @JsonProperty("dingtalkServer")
    private DatasetsDetailResApiDatasetServerDingtalkServer dingtalkServer;

    @JsonProperty("permissionSync")
    private Boolean permissionSync;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResApiDatasetServer() {}

    /**
     * API 服务器配置
     */
    @JsonProperty("apiServer")
    public DatasetsDetailResApiDatasetServerApiServer apiServer() {
      return apiServer;
    }

    /**
     * 飞书服务器配置
     */
    @JsonProperty("feishuServer")
    public DatasetsDetailResApiDatasetServerFeishuServer feishuServer() {
      return feishuServer;
    }

    /**
     * 语雀服务器配置
     */
    @JsonProperty("yuqueServer")
    public DatasetsDetailResApiDatasetServerYuqueServer yuqueServer() {
      return yuqueServer;
    }

    /**
     * 钉钉知识库配置
     */
    @JsonProperty("dingtalkServer")
    public DatasetsDetailResApiDatasetServerDingtalkServer dingtalkServer() {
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
  public static final class DatasetsDetailResExternalDatasetConfig {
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

    private DatasetsDetailResExternalDatasetConfig() {}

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
  public static final class DatasetsDetailResApiServer {
    @JsonProperty("baseUrl")
    private String baseUrl;

    @JsonProperty("authorization")
    private String authorization;

    @JsonProperty("basePath")
    private String basePath;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResApiServer() {}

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
  public static final class DatasetsDetailResFeishuServer {
    @JsonProperty("appId")
    private String appId;

    @JsonProperty("appSecret")
    private String appSecret;

    @JsonProperty("folderToken")
    private String folderToken;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResFeishuServer() {}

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
  public static final class DatasetsDetailResYuqueServer {
    @JsonProperty("userId")
    private String userId;

    @JsonProperty("token")
    private String token;

    @JsonProperty("basePath")
    private String basePath;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResYuqueServer() {}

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
  public static final class DatasetsDetailResDingtalkServer {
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

    private DatasetsDetailResDingtalkServer() {}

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
   * 每固定计价单位的积分单价；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResVectorModelPricing {
    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVectorModelPricing() {}

    /**
     * 综合单价；Token/TTS 字符每百万数量，STT 时长模式固定为每 60 秒
     */
    @JsonProperty("unitPrice")
    public Double unitPrice() {
      return unitPrice;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResVectorModelConfig {
    @JsonProperty("defaultToken")
    private Double defaultToken;

    @JsonProperty("maxToken")
    private Double maxToken;

    @JsonProperty("weight")
    private Double weight;

    @JsonProperty("hidden")
    private Boolean hidden;

    @JsonProperty("vision")
    private Boolean vision;

    @JsonProperty("normalization")
    private Boolean normalization;

    @JsonProperty("batchSize")
    private Double batchSize;

    @JsonProperty("defaultConfig")
    private Map<String, Object> defaultConfig;

    @JsonProperty("dbConfig")
    private Map<String, Object> dbConfig;

    @JsonProperty("queryConfig")
    private Map<String, Object> queryConfig;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVectorModelConfig() {}

    @JsonProperty("defaultToken")
    public Double defaultToken() {
      return defaultToken;
    }

    @JsonProperty("maxToken")
    public Double maxToken() {
      return maxToken;
    }

    @JsonProperty("weight")
    public Double weight() {
      return weight;
    }

    @JsonProperty("hidden")
    public Boolean hidden() {
      return hidden;
    }

    @JsonProperty("vision")
    public Boolean vision() {
      return vision;
    }

    @JsonProperty("normalization")
    public Boolean normalization() {
      return normalization;
    }

    @JsonProperty("batchSize")
    public Double batchSize() {
      return batchSize;
    }

    @JsonProperty("defaultConfig")
    public Map<String, Object> defaultConfig() {
      return defaultConfig;
    }

    @JsonProperty("dbConfig")
    public Map<String, Object> dbConfig() {
      return dbConfig;
    }

    @JsonProperty("queryConfig")
    public Map<String, Object> queryConfig() {
      return queryConfig;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 向量模型；模型已删除时为空，已停用模型仍返回展示数据
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResVectorModel {
    @JsonProperty("pricing")
    private DatasetsDetailResVectorModelPricing pricing;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("teamId")
    private String teamId;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("requestUrl")
    private String requestUrl;

    @JsonProperty("requestAuth")
    private String requestAuth;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private DatasetsDetailResVectorModelConfig config;

    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("avatar")
    private String avatar;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVectorModel() {}

    /**
     * 每固定计价单位的积分单价；缺省免费
     */
    @JsonProperty("pricing")
    public DatasetsDetailResVectorModelPricing pricing() {
      return pricing;
    }

    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    @JsonProperty("model")
    public String model() {
      return model;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * Allowed values: "system", "team".
     */
    @JsonProperty("scope")
    public String scope() {
      return scope;
    }

    /**
     * 同一作用域内的模型展示 rank，数值越小越靠前
     */
    @JsonProperty("sortOrder")
    public Long sortOrder() {
      return sortOrder;
    }

    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    @JsonProperty("teamId")
    public String teamId() {
      return teamId;
    }

    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
    }

    /**
     * 系统模型计划下架时间，按东八区所选日期零点保存。更新省略时保留，null 清空
     */
    @JsonProperty("plannedDeprecationAt")
    public String plannedDeprecationAt() {
      return plannedDeprecationAt;
    }

    /**
     * 模型是否即将下架
     */
    @JsonProperty("isUpcomingDeprecation")
    public Boolean isUpcomingDeprecation() {
      return isUpcomingDeprecation;
    }

    @JsonProperty("requestUrl")
    public String requestUrl() {
      return requestUrl;
    }

    @JsonProperty("requestAuth")
    public String requestAuth() {
      return requestAuth;
    }

    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * Fixed value: "embedding".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public DatasetsDetailResVectorModelConfig config() {
      return config;
    }

    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResAgentModelPricingTiersItem {
    @JsonProperty("maxInputTokensK")
    private Long maxInputTokensK;

    @JsonProperty("inputPrice")
    private Double inputPrice;

    @JsonProperty("outputPrice")
    private Double outputPrice;

    @JsonProperty("cacheReadPrice")
    private Double cacheReadPrice;

    @JsonProperty("cacheCreationPrice")
    private Double cacheCreationPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResAgentModelPricingTiersItem() {}

    /**
     * 本档输入上限，单位 K Tokens；省略表示无限
     */
    @JsonProperty("maxInputTokensK")
    public Long maxInputTokensK() {
      return maxInputTokensK;
    }

    /**
     * 每百万输入 Tokens 的积分单价
     */
    @JsonProperty("inputPrice")
    public Double inputPrice() {
      return inputPrice;
    }

    /**
     * 每百万输出 Tokens 的积分单价
     */
    @JsonProperty("outputPrice")
    public Double outputPrice() {
      return outputPrice;
    }

    /**
     * 每百万缓存读取 Tokens 的积分单价；缺省沿用输入价，0 表示免费
     */
    @JsonProperty("cacheReadPrice")
    public Double cacheReadPrice() {
      return cacheReadPrice;
    }

    /**
     * 每百万缓存创建 Tokens 的积分单价；缺省沿用输入价，0 表示免费
     */
    @JsonProperty("cacheCreationPrice")
    public Double cacheCreationPrice() {
      return cacheCreationPrice;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * LLM 每百万 Tokens 阶梯价格；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResAgentModelPricing {
    @JsonProperty("tiers")
    private List<DatasetsDetailResAgentModelPricingTiersItem> tiers;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResAgentModelPricing() {}

    /**
     * LLM 阶梯价格，下限从上一档上限推导
     */
    @JsonProperty("tiers")
    public List<DatasetsDetailResAgentModelPricingTiersItem> tiers() {
      return tiers;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResAgentModelConfig {
    @JsonProperty("maxContext")
    private Double maxContext;

    @JsonProperty("maxResponse")
    private Double maxResponse;

    @JsonProperty("quoteMaxToken")
    private Double quoteMaxToken;

    @JsonProperty("maxTemperature")
    private Double maxTemperature;

    @JsonProperty("showTopP")
    private Boolean showTopP;

    @JsonProperty("responseFormatList")
    private List<String> responseFormatList;

    @JsonProperty("showStopSign")
    private Boolean showStopSign;

    @Deprecated
    @JsonProperty("censor")
    private Boolean censor;

    @JsonProperty("vision")
    private Boolean vision;

    @JsonProperty("audio")
    private Boolean audio;

    @JsonProperty("video")
    private Boolean video;

    @JsonProperty("reasoning")
    private Boolean reasoning;

    @JsonProperty("reasoningEffort")
    private Boolean reasoningEffort;

    @JsonProperty("reasoningEffortList")
    private List<String> reasoningEffortList;

    @JsonProperty("functionCall")
    private Boolean functionCall;

    @JsonProperty("toolChoice")
    private Boolean toolChoice;

    @JsonProperty("defaultSystemChatPrompt")
    private String defaultSystemChatPrompt;

    @JsonProperty("defaultConfig")
    private Map<String, Object> defaultConfig;

    @JsonProperty("fieldMap")
    private Map<String, String> fieldMap;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResAgentModelConfig() {}

    @JsonProperty("maxContext")
    public Double maxContext() {
      return maxContext;
    }

    @JsonProperty("maxResponse")
    public Double maxResponse() {
      return maxResponse;
    }

    @JsonProperty("quoteMaxToken")
    public Double quoteMaxToken() {
      return quoteMaxToken;
    }

    @JsonProperty("maxTemperature")
    public Double maxTemperature() {
      return maxTemperature;
    }

    @JsonProperty("showTopP")
    public Boolean showTopP() {
      return showTopP;
    }

    @JsonProperty("responseFormatList")
    public List<String> responseFormatList() {
      return responseFormatList;
    }

    @JsonProperty("showStopSign")
    public Boolean showStopSign() {
      return showStopSign;
    }

    /**
     * 已弃用：敏感词校验已迁移至内容审查策略，运行时不再读取该字段
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("censor")
    public Boolean censor() {
      return censor;
    }

    @JsonProperty("vision")
    public Boolean vision() {
      return vision;
    }

    @JsonProperty("audio")
    public Boolean audio() {
      return audio;
    }

    @JsonProperty("video")
    public Boolean video() {
      return video;
    }

    @JsonProperty("reasoning")
    public Boolean reasoning() {
      return reasoning;
    }

    @JsonProperty("reasoningEffort")
    public Boolean reasoningEffort() {
      return reasoningEffort;
    }

    /**
     * 模型可用的思考等级列表，取值对齐 AI Proxy 思考等级配置
     */
    @JsonProperty("reasoningEffortList")
    public List<String> reasoningEffortList() {
      return reasoningEffortList;
    }

    @JsonProperty("functionCall")
    public Boolean functionCall() {
      return functionCall;
    }

    @JsonProperty("toolChoice")
    public Boolean toolChoice() {
      return toolChoice;
    }

    @JsonProperty("defaultSystemChatPrompt")
    public String defaultSystemChatPrompt() {
      return defaultSystemChatPrompt;
    }

    @JsonProperty("defaultConfig")
    public Map<String, Object> defaultConfig() {
      return defaultConfig;
    }

    @JsonProperty("fieldMap")
    public Map<String, String> fieldMap() {
      return fieldMap;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * AI 模型；模型已删除时为空，已停用模型仍返回展示数据
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResAgentModel {
    @JsonProperty("pricing")
    private DatasetsDetailResAgentModelPricing pricing;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("teamId")
    private String teamId;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("requestUrl")
    private String requestUrl;

    @JsonProperty("requestAuth")
    private String requestAuth;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private DatasetsDetailResAgentModelConfig config;

    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("avatar")
    private String avatar;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResAgentModel() {}

    /**
     * LLM 每百万 Tokens 阶梯价格；缺省免费
     */
    @JsonProperty("pricing")
    public DatasetsDetailResAgentModelPricing pricing() {
      return pricing;
    }

    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    @JsonProperty("model")
    public String model() {
      return model;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * Allowed values: "system", "team".
     */
    @JsonProperty("scope")
    public String scope() {
      return scope;
    }

    /**
     * 同一作用域内的模型展示 rank，数值越小越靠前
     */
    @JsonProperty("sortOrder")
    public Long sortOrder() {
      return sortOrder;
    }

    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    @JsonProperty("teamId")
    public String teamId() {
      return teamId;
    }

    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
    }

    /**
     * 系统模型计划下架时间，按东八区所选日期零点保存。更新省略时保留，null 清空
     */
    @JsonProperty("plannedDeprecationAt")
    public String plannedDeprecationAt() {
      return plannedDeprecationAt;
    }

    /**
     * 模型是否即将下架
     */
    @JsonProperty("isUpcomingDeprecation")
    public Boolean isUpcomingDeprecation() {
      return isUpcomingDeprecation;
    }

    @JsonProperty("requestUrl")
    public String requestUrl() {
      return requestUrl;
    }

    @JsonProperty("requestAuth")
    public String requestAuth() {
      return requestAuth;
    }

    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * Fixed value: "llm".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public DatasetsDetailResAgentModelConfig config() {
      return config;
    }

    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResVlmModelPricingTiersItem {
    @JsonProperty("maxInputTokensK")
    private Long maxInputTokensK;

    @JsonProperty("inputPrice")
    private Double inputPrice;

    @JsonProperty("outputPrice")
    private Double outputPrice;

    @JsonProperty("cacheReadPrice")
    private Double cacheReadPrice;

    @JsonProperty("cacheCreationPrice")
    private Double cacheCreationPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVlmModelPricingTiersItem() {}

    /**
     * 本档输入上限，单位 K Tokens；省略表示无限
     */
    @JsonProperty("maxInputTokensK")
    public Long maxInputTokensK() {
      return maxInputTokensK;
    }

    /**
     * 每百万输入 Tokens 的积分单价
     */
    @JsonProperty("inputPrice")
    public Double inputPrice() {
      return inputPrice;
    }

    /**
     * 每百万输出 Tokens 的积分单价
     */
    @JsonProperty("outputPrice")
    public Double outputPrice() {
      return outputPrice;
    }

    /**
     * 每百万缓存读取 Tokens 的积分单价；缺省沿用输入价，0 表示免费
     */
    @JsonProperty("cacheReadPrice")
    public Double cacheReadPrice() {
      return cacheReadPrice;
    }

    /**
     * 每百万缓存创建 Tokens 的积分单价；缺省沿用输入价，0 表示免费
     */
    @JsonProperty("cacheCreationPrice")
    public Double cacheCreationPrice() {
      return cacheCreationPrice;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * LLM 每百万 Tokens 阶梯价格；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResVlmModelPricing {
    @JsonProperty("tiers")
    private List<DatasetsDetailResVlmModelPricingTiersItem> tiers;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVlmModelPricing() {}

    /**
     * LLM 阶梯价格，下限从上一档上限推导
     */
    @JsonProperty("tiers")
    public List<DatasetsDetailResVlmModelPricingTiersItem> tiers() {
      return tiers;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResVlmModelConfig {
    @JsonProperty("maxContext")
    private Double maxContext;

    @JsonProperty("maxResponse")
    private Double maxResponse;

    @JsonProperty("quoteMaxToken")
    private Double quoteMaxToken;

    @JsonProperty("maxTemperature")
    private Double maxTemperature;

    @JsonProperty("showTopP")
    private Boolean showTopP;

    @JsonProperty("responseFormatList")
    private List<String> responseFormatList;

    @JsonProperty("showStopSign")
    private Boolean showStopSign;

    @Deprecated
    @JsonProperty("censor")
    private Boolean censor;

    @JsonProperty("vision")
    private Boolean vision;

    @JsonProperty("audio")
    private Boolean audio;

    @JsonProperty("video")
    private Boolean video;

    @JsonProperty("reasoning")
    private Boolean reasoning;

    @JsonProperty("reasoningEffort")
    private Boolean reasoningEffort;

    @JsonProperty("reasoningEffortList")
    private List<String> reasoningEffortList;

    @JsonProperty("functionCall")
    private Boolean functionCall;

    @JsonProperty("toolChoice")
    private Boolean toolChoice;

    @JsonProperty("defaultSystemChatPrompt")
    private String defaultSystemChatPrompt;

    @JsonProperty("defaultConfig")
    private Map<String, Object> defaultConfig;

    @JsonProperty("fieldMap")
    private Map<String, String> fieldMap;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVlmModelConfig() {}

    @JsonProperty("maxContext")
    public Double maxContext() {
      return maxContext;
    }

    @JsonProperty("maxResponse")
    public Double maxResponse() {
      return maxResponse;
    }

    @JsonProperty("quoteMaxToken")
    public Double quoteMaxToken() {
      return quoteMaxToken;
    }

    @JsonProperty("maxTemperature")
    public Double maxTemperature() {
      return maxTemperature;
    }

    @JsonProperty("showTopP")
    public Boolean showTopP() {
      return showTopP;
    }

    @JsonProperty("responseFormatList")
    public List<String> responseFormatList() {
      return responseFormatList;
    }

    @JsonProperty("showStopSign")
    public Boolean showStopSign() {
      return showStopSign;
    }

    /**
     * 已弃用：敏感词校验已迁移至内容审查策略，运行时不再读取该字段
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("censor")
    public Boolean censor() {
      return censor;
    }

    @JsonProperty("vision")
    public Boolean vision() {
      return vision;
    }

    @JsonProperty("audio")
    public Boolean audio() {
      return audio;
    }

    @JsonProperty("video")
    public Boolean video() {
      return video;
    }

    @JsonProperty("reasoning")
    public Boolean reasoning() {
      return reasoning;
    }

    @JsonProperty("reasoningEffort")
    public Boolean reasoningEffort() {
      return reasoningEffort;
    }

    /**
     * 模型可用的思考等级列表，取值对齐 AI Proxy 思考等级配置
     */
    @JsonProperty("reasoningEffortList")
    public List<String> reasoningEffortList() {
      return reasoningEffortList;
    }

    @JsonProperty("functionCall")
    public Boolean functionCall() {
      return functionCall;
    }

    @JsonProperty("toolChoice")
    public Boolean toolChoice() {
      return toolChoice;
    }

    @JsonProperty("defaultSystemChatPrompt")
    public String defaultSystemChatPrompt() {
      return defaultSystemChatPrompt;
    }

    @JsonProperty("defaultConfig")
    public Map<String, Object> defaultConfig() {
      return defaultConfig;
    }

    @JsonProperty("fieldMap")
    public Map<String, String> fieldMap() {
      return fieldMap;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 视觉语言模型
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResVlmModel {
    @JsonProperty("pricing")
    private DatasetsDetailResVlmModelPricing pricing;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("teamId")
    private String teamId;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("requestUrl")
    private String requestUrl;

    @JsonProperty("requestAuth")
    private String requestAuth;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private DatasetsDetailResVlmModelConfig config;

    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("avatar")
    private String avatar;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVlmModel() {}

    /**
     * LLM 每百万 Tokens 阶梯价格；缺省免费
     */
    @JsonProperty("pricing")
    public DatasetsDetailResVlmModelPricing pricing() {
      return pricing;
    }

    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    @JsonProperty("model")
    public String model() {
      return model;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * Allowed values: "system", "team".
     */
    @JsonProperty("scope")
    public String scope() {
      return scope;
    }

    /**
     * 同一作用域内的模型展示 rank，数值越小越靠前
     */
    @JsonProperty("sortOrder")
    public Long sortOrder() {
      return sortOrder;
    }

    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    @JsonProperty("teamId")
    public String teamId() {
      return teamId;
    }

    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
    }

    /**
     * 系统模型计划下架时间，按东八区所选日期零点保存。更新省略时保留，null 清空
     */
    @JsonProperty("plannedDeprecationAt")
    public String plannedDeprecationAt() {
      return plannedDeprecationAt;
    }

    /**
     * 模型是否即将下架
     */
    @JsonProperty("isUpcomingDeprecation")
    public Boolean isUpcomingDeprecation() {
      return isUpcomingDeprecation;
    }

    @JsonProperty("requestUrl")
    public String requestUrl() {
      return requestUrl;
    }

    @JsonProperty("requestAuth")
    public String requestAuth() {
      return requestAuth;
    }

    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * Fixed value: "llm".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public DatasetsDetailResVlmModelConfig config() {
      return config;
    }

    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResAudioModelPricingTiersItem {
    @JsonProperty("maxInputTokensK")
    private Long maxInputTokensK;

    @JsonProperty("inputPrice")
    private Double inputPrice;

    @JsonProperty("outputPrice")
    private Double outputPrice;

    @JsonProperty("cacheReadPrice")
    private Double cacheReadPrice;

    @JsonProperty("cacheCreationPrice")
    private Double cacheCreationPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResAudioModelPricingTiersItem() {}

    /**
     * 本档输入上限，单位 K Tokens；省略表示无限
     */
    @JsonProperty("maxInputTokensK")
    public Long maxInputTokensK() {
      return maxInputTokensK;
    }

    /**
     * 每百万输入 Tokens 的积分单价
     */
    @JsonProperty("inputPrice")
    public Double inputPrice() {
      return inputPrice;
    }

    /**
     * 每百万输出 Tokens 的积分单价
     */
    @JsonProperty("outputPrice")
    public Double outputPrice() {
      return outputPrice;
    }

    /**
     * 每百万缓存读取 Tokens 的积分单价；缺省沿用输入价，0 表示免费
     */
    @JsonProperty("cacheReadPrice")
    public Double cacheReadPrice() {
      return cacheReadPrice;
    }

    /**
     * 每百万缓存创建 Tokens 的积分单价；缺省沿用输入价，0 表示免费
     */
    @JsonProperty("cacheCreationPrice")
    public Double cacheCreationPrice() {
      return cacheCreationPrice;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * LLM 每百万 Tokens 阶梯价格；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResAudioModelPricing {
    @JsonProperty("tiers")
    private List<DatasetsDetailResAudioModelPricingTiersItem> tiers;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResAudioModelPricing() {}

    /**
     * LLM 阶梯价格，下限从上一档上限推导
     */
    @JsonProperty("tiers")
    public List<DatasetsDetailResAudioModelPricingTiersItem> tiers() {
      return tiers;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResAudioModelConfig {
    @JsonProperty("maxContext")
    private Double maxContext;

    @JsonProperty("maxResponse")
    private Double maxResponse;

    @JsonProperty("quoteMaxToken")
    private Double quoteMaxToken;

    @JsonProperty("maxTemperature")
    private Double maxTemperature;

    @JsonProperty("showTopP")
    private Boolean showTopP;

    @JsonProperty("responseFormatList")
    private List<String> responseFormatList;

    @JsonProperty("showStopSign")
    private Boolean showStopSign;

    @Deprecated
    @JsonProperty("censor")
    private Boolean censor;

    @JsonProperty("vision")
    private Boolean vision;

    @JsonProperty("audio")
    private Boolean audio;

    @JsonProperty("video")
    private Boolean video;

    @JsonProperty("reasoning")
    private Boolean reasoning;

    @JsonProperty("reasoningEffort")
    private Boolean reasoningEffort;

    @JsonProperty("reasoningEffortList")
    private List<String> reasoningEffortList;

    @JsonProperty("functionCall")
    private Boolean functionCall;

    @JsonProperty("toolChoice")
    private Boolean toolChoice;

    @JsonProperty("defaultSystemChatPrompt")
    private String defaultSystemChatPrompt;

    @JsonProperty("defaultConfig")
    private Map<String, Object> defaultConfig;

    @JsonProperty("fieldMap")
    private Map<String, String> fieldMap;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResAudioModelConfig() {}

    @JsonProperty("maxContext")
    public Double maxContext() {
      return maxContext;
    }

    @JsonProperty("maxResponse")
    public Double maxResponse() {
      return maxResponse;
    }

    @JsonProperty("quoteMaxToken")
    public Double quoteMaxToken() {
      return quoteMaxToken;
    }

    @JsonProperty("maxTemperature")
    public Double maxTemperature() {
      return maxTemperature;
    }

    @JsonProperty("showTopP")
    public Boolean showTopP() {
      return showTopP;
    }

    @JsonProperty("responseFormatList")
    public List<String> responseFormatList() {
      return responseFormatList;
    }

    @JsonProperty("showStopSign")
    public Boolean showStopSign() {
      return showStopSign;
    }

    /**
     * 已弃用：敏感词校验已迁移至内容审查策略，运行时不再读取该字段
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("censor")
    public Boolean censor() {
      return censor;
    }

    @JsonProperty("vision")
    public Boolean vision() {
      return vision;
    }

    @JsonProperty("audio")
    public Boolean audio() {
      return audio;
    }

    @JsonProperty("video")
    public Boolean video() {
      return video;
    }

    @JsonProperty("reasoning")
    public Boolean reasoning() {
      return reasoning;
    }

    @JsonProperty("reasoningEffort")
    public Boolean reasoningEffort() {
      return reasoningEffort;
    }

    /**
     * 模型可用的思考等级列表，取值对齐 AI Proxy 思考等级配置
     */
    @JsonProperty("reasoningEffortList")
    public List<String> reasoningEffortList() {
      return reasoningEffortList;
    }

    @JsonProperty("functionCall")
    public Boolean functionCall() {
      return functionCall;
    }

    @JsonProperty("toolChoice")
    public Boolean toolChoice() {
      return toolChoice;
    }

    @JsonProperty("defaultSystemChatPrompt")
    public String defaultSystemChatPrompt() {
      return defaultSystemChatPrompt;
    }

    @JsonProperty("defaultConfig")
    public Map<String, Object> defaultConfig() {
      return defaultConfig;
    }

    @JsonProperty("fieldMap")
    public Map<String, String> fieldMap() {
      return fieldMap;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 音频理解模型
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResAudioModel {
    @JsonProperty("pricing")
    private DatasetsDetailResAudioModelPricing pricing;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("teamId")
    private String teamId;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("requestUrl")
    private String requestUrl;

    @JsonProperty("requestAuth")
    private String requestAuth;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private DatasetsDetailResAudioModelConfig config;

    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("avatar")
    private String avatar;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResAudioModel() {}

    /**
     * LLM 每百万 Tokens 阶梯价格；缺省免费
     */
    @JsonProperty("pricing")
    public DatasetsDetailResAudioModelPricing pricing() {
      return pricing;
    }

    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    @JsonProperty("model")
    public String model() {
      return model;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * Allowed values: "system", "team".
     */
    @JsonProperty("scope")
    public String scope() {
      return scope;
    }

    /**
     * 同一作用域内的模型展示 rank，数值越小越靠前
     */
    @JsonProperty("sortOrder")
    public Long sortOrder() {
      return sortOrder;
    }

    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    @JsonProperty("teamId")
    public String teamId() {
      return teamId;
    }

    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
    }

    /**
     * 系统模型计划下架时间，按东八区所选日期零点保存。更新省略时保留，null 清空
     */
    @JsonProperty("plannedDeprecationAt")
    public String plannedDeprecationAt() {
      return plannedDeprecationAt;
    }

    /**
     * 模型是否即将下架
     */
    @JsonProperty("isUpcomingDeprecation")
    public Boolean isUpcomingDeprecation() {
      return isUpcomingDeprecation;
    }

    @JsonProperty("requestUrl")
    public String requestUrl() {
      return requestUrl;
    }

    @JsonProperty("requestAuth")
    public String requestAuth() {
      return requestAuth;
    }

    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * Fixed value: "llm".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public DatasetsDetailResAudioModelConfig config() {
      return config;
    }

    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResVideoModelPricingTiersItem {
    @JsonProperty("maxInputTokensK")
    private Long maxInputTokensK;

    @JsonProperty("inputPrice")
    private Double inputPrice;

    @JsonProperty("outputPrice")
    private Double outputPrice;

    @JsonProperty("cacheReadPrice")
    private Double cacheReadPrice;

    @JsonProperty("cacheCreationPrice")
    private Double cacheCreationPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVideoModelPricingTiersItem() {}

    /**
     * 本档输入上限，单位 K Tokens；省略表示无限
     */
    @JsonProperty("maxInputTokensK")
    public Long maxInputTokensK() {
      return maxInputTokensK;
    }

    /**
     * 每百万输入 Tokens 的积分单价
     */
    @JsonProperty("inputPrice")
    public Double inputPrice() {
      return inputPrice;
    }

    /**
     * 每百万输出 Tokens 的积分单价
     */
    @JsonProperty("outputPrice")
    public Double outputPrice() {
      return outputPrice;
    }

    /**
     * 每百万缓存读取 Tokens 的积分单价；缺省沿用输入价，0 表示免费
     */
    @JsonProperty("cacheReadPrice")
    public Double cacheReadPrice() {
      return cacheReadPrice;
    }

    /**
     * 每百万缓存创建 Tokens 的积分单价；缺省沿用输入价，0 表示免费
     */
    @JsonProperty("cacheCreationPrice")
    public Double cacheCreationPrice() {
      return cacheCreationPrice;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * LLM 每百万 Tokens 阶梯价格；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResVideoModelPricing {
    @JsonProperty("tiers")
    private List<DatasetsDetailResVideoModelPricingTiersItem> tiers;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVideoModelPricing() {}

    /**
     * LLM 阶梯价格，下限从上一档上限推导
     */
    @JsonProperty("tiers")
    public List<DatasetsDetailResVideoModelPricingTiersItem> tiers() {
      return tiers;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResVideoModelConfig {
    @JsonProperty("maxContext")
    private Double maxContext;

    @JsonProperty("maxResponse")
    private Double maxResponse;

    @JsonProperty("quoteMaxToken")
    private Double quoteMaxToken;

    @JsonProperty("maxTemperature")
    private Double maxTemperature;

    @JsonProperty("showTopP")
    private Boolean showTopP;

    @JsonProperty("responseFormatList")
    private List<String> responseFormatList;

    @JsonProperty("showStopSign")
    private Boolean showStopSign;

    @Deprecated
    @JsonProperty("censor")
    private Boolean censor;

    @JsonProperty("vision")
    private Boolean vision;

    @JsonProperty("audio")
    private Boolean audio;

    @JsonProperty("video")
    private Boolean video;

    @JsonProperty("reasoning")
    private Boolean reasoning;

    @JsonProperty("reasoningEffort")
    private Boolean reasoningEffort;

    @JsonProperty("reasoningEffortList")
    private List<String> reasoningEffortList;

    @JsonProperty("functionCall")
    private Boolean functionCall;

    @JsonProperty("toolChoice")
    private Boolean toolChoice;

    @JsonProperty("defaultSystemChatPrompt")
    private String defaultSystemChatPrompt;

    @JsonProperty("defaultConfig")
    private Map<String, Object> defaultConfig;

    @JsonProperty("fieldMap")
    private Map<String, String> fieldMap;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVideoModelConfig() {}

    @JsonProperty("maxContext")
    public Double maxContext() {
      return maxContext;
    }

    @JsonProperty("maxResponse")
    public Double maxResponse() {
      return maxResponse;
    }

    @JsonProperty("quoteMaxToken")
    public Double quoteMaxToken() {
      return quoteMaxToken;
    }

    @JsonProperty("maxTemperature")
    public Double maxTemperature() {
      return maxTemperature;
    }

    @JsonProperty("showTopP")
    public Boolean showTopP() {
      return showTopP;
    }

    @JsonProperty("responseFormatList")
    public List<String> responseFormatList() {
      return responseFormatList;
    }

    @JsonProperty("showStopSign")
    public Boolean showStopSign() {
      return showStopSign;
    }

    /**
     * 已弃用：敏感词校验已迁移至内容审查策略，运行时不再读取该字段
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("censor")
    public Boolean censor() {
      return censor;
    }

    @JsonProperty("vision")
    public Boolean vision() {
      return vision;
    }

    @JsonProperty("audio")
    public Boolean audio() {
      return audio;
    }

    @JsonProperty("video")
    public Boolean video() {
      return video;
    }

    @JsonProperty("reasoning")
    public Boolean reasoning() {
      return reasoning;
    }

    @JsonProperty("reasoningEffort")
    public Boolean reasoningEffort() {
      return reasoningEffort;
    }

    /**
     * 模型可用的思考等级列表，取值对齐 AI Proxy 思考等级配置
     */
    @JsonProperty("reasoningEffortList")
    public List<String> reasoningEffortList() {
      return reasoningEffortList;
    }

    @JsonProperty("functionCall")
    public Boolean functionCall() {
      return functionCall;
    }

    @JsonProperty("toolChoice")
    public Boolean toolChoice() {
      return toolChoice;
    }

    @JsonProperty("defaultSystemChatPrompt")
    public String defaultSystemChatPrompt() {
      return defaultSystemChatPrompt;
    }

    @JsonProperty("defaultConfig")
    public Map<String, Object> defaultConfig() {
      return defaultConfig;
    }

    @JsonProperty("fieldMap")
    public Map<String, String> fieldMap() {
      return fieldMap;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 视频理解模型
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResVideoModel {
    @JsonProperty("pricing")
    private DatasetsDetailResVideoModelPricing pricing;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("teamId")
    private String teamId;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("requestUrl")
    private String requestUrl;

    @JsonProperty("requestAuth")
    private String requestAuth;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private DatasetsDetailResVideoModelConfig config;

    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("avatar")
    private String avatar;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResVideoModel() {}

    /**
     * LLM 每百万 Tokens 阶梯价格；缺省免费
     */
    @JsonProperty("pricing")
    public DatasetsDetailResVideoModelPricing pricing() {
      return pricing;
    }

    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    @JsonProperty("model")
    public String model() {
      return model;
    }

    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * Allowed values: "system", "team".
     */
    @JsonProperty("scope")
    public String scope() {
      return scope;
    }

    /**
     * 同一作用域内的模型展示 rank，数值越小越靠前
     */
    @JsonProperty("sortOrder")
    public Long sortOrder() {
      return sortOrder;
    }

    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    @JsonProperty("teamId")
    public String teamId() {
      return teamId;
    }

    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
    }

    /**
     * 系统模型计划下架时间，按东八区所选日期零点保存。更新省略时保留，null 清空
     */
    @JsonProperty("plannedDeprecationAt")
    public String plannedDeprecationAt() {
      return plannedDeprecationAt;
    }

    /**
     * 模型是否即将下架
     */
    @JsonProperty("isUpcomingDeprecation")
    public Boolean isUpcomingDeprecation() {
      return isUpcomingDeprecation;
    }

    @JsonProperty("requestUrl")
    public String requestUrl() {
      return requestUrl;
    }

    @JsonProperty("requestAuth")
    public String requestAuth() {
      return requestAuth;
    }

    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * Fixed value: "llm".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public DatasetsDetailResVideoModelConfig config() {
      return config;
    }

    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 第三方知识库关联插件的实时可用状态与能力声明
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsDetailResExternalDatasetMeta {
    @JsonProperty("available")
    private Boolean available;

    @JsonProperty("reason")
    private String reason;

    @JsonProperty("pluginName")
    private Object pluginName;

    @JsonProperty("pluginAvatar")
    private String pluginAvatar;

    @JsonProperty("secretSchema")
    private Map<String, Object> secretSchema;

    @JsonProperty("inputSchema")
    private Map<String, Object> inputSchema;

    @JsonProperty("supportedEvents")
    private List<String> supportedEvents;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsDetailResExternalDatasetMeta() {}

    /**
     * 绑定插件当前是否处于激活可用状态
     */
    @JsonProperty("available")
    public Boolean available() {
      return available;
    }

    /**
     * 不可用原因说明
     */
    @JsonProperty("reason")
    public String reason() {
      return reason;
    }

    /**
     * 插件多语言名称
     */
    @JsonProperty("pluginName")
    public Object pluginName() {
      return pluginName;
    }

    /**
     * 插件图标 URL
     */
    @JsonProperty("pluginAvatar")
    public String pluginAvatar() {
      return pluginAvatar;
    }

    /**
     * 插件单层配置 Schema
     */
    @JsonProperty("secretSchema")
    public Map<String, Object> secretSchema() {
      return secretSchema;
    }

    /**
     * 插件检索参数能力 Schema
     */
    @JsonProperty("inputSchema")
    public Map<String, Object> inputSchema() {
      return inputSchema;
    }

    /**
     * 插件声明支持的运行时事件集合
     */
    @JsonProperty("supportedEvents")
    public List<String> supportedEvents() {
      return supportedEvents;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class DatasetsDetailResPermission {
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

    private DatasetsDetailResPermission() {}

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
