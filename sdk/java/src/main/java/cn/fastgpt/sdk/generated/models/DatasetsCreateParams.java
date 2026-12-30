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
 * DatasetsCreateParams represents request parameters for {@code datasets.create} (POST /core/dataset/create).
 */
public final class DatasetsCreateParams {
  @JsonProperty("parentId")
  private final JsonField<String> parentId;

  @JsonProperty("type")
  private final String type;

  @JsonProperty("name")
  private final String name;

  @JsonProperty("intro")
  private final String intro;

  @JsonProperty("avatar")
  private final JsonField<String> avatar;

  @JsonProperty("vectorModelId")
  private final JsonField<String> vectorModelId;

  @Deprecated
  @JsonProperty("vectorModel")
  private final JsonField<String> vectorModel;

  @JsonProperty("agentModelId")
  private final JsonField<String> agentModelId;

  @Deprecated
  @JsonProperty("agentModel")
  private final JsonField<String> agentModel;

  @JsonProperty("vlmModelId")
  private final JsonField<String> vlmModelId;

  @Deprecated
  @JsonProperty("vlmModel")
  private final JsonField<String> vlmModel;

  @JsonProperty("audioModelId")
  private final JsonField<String> audioModelId;

  @JsonProperty("videoModelId")
  private final JsonField<String> videoModelId;

  @JsonProperty("apiDatasetServer")
  private final JsonField<DatasetsCreateParamsApiDatasetServer> apiDatasetServer;

  @JsonProperty("externalDatasetConfig")
  private final JsonField<DatasetsCreateParamsExternalDatasetConfig> externalDatasetConfig;

  @JsonProperty("sangforFileParseConfig")
  private final JsonField<DatasetsCreateParamsSangforFileParseConfig> sangforFileParseConfig;

  @JsonProperty("inheritPermission")
  private final JsonField<Boolean> inheritPermission;

  private DatasetsCreateParams(Builder builder) {
    this.parentId = builder.parentId;
    this.type = Objects.requireNonNull(builder.type, "type must not be null");
    this.name = Objects.requireNonNull(builder.name, "name must not be null");
    this.intro = Objects.requireNonNull(builder.intro, "intro must not be null");
    this.avatar = builder.avatar;
    this.vectorModelId = builder.vectorModelId;
    this.vectorModel = builder.vectorModel;
    this.agentModelId = builder.agentModelId;
    this.agentModel = builder.agentModel;
    this.vlmModelId = builder.vlmModelId;
    this.vlmModel = builder.vlmModel;
    this.audioModelId = builder.audioModelId;
    this.videoModelId = builder.videoModelId;
    this.apiDatasetServer = builder.apiDatasetServer;
    this.externalDatasetConfig = builder.externalDatasetConfig;
    this.sangforFileParseConfig = builder.sangforFileParseConfig;
    this.inheritPermission = builder.inheritPermission;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.parentId = this.parentId;
    b.type = this.type;
    b.name = this.name;
    b.intro = this.intro;
    b.avatar = this.avatar;
    b.vectorModelId = this.vectorModelId;
    b.vectorModel = this.vectorModel;
    b.agentModelId = this.agentModelId;
    b.agentModel = this.agentModel;
    b.vlmModelId = this.vlmModelId;
    b.vlmModel = this.vlmModel;
    b.audioModelId = this.audioModelId;
    b.videoModelId = this.videoModelId;
    b.apiDatasetServer = this.apiDatasetServer;
    b.externalDatasetConfig = this.externalDatasetConfig;
    b.sangforFileParseConfig = this.sangforFileParseConfig;
    b.inheritPermission = this.inheritPermission;
    return b;
  }

  /**
   * 父级文件夹 ID,不传则创建在根目录
   */
  @JsonProperty("parentId")
  public JsonField<String> parentId() {
    return parentId;
  }

  /**
   * 知识库类型
   * Allowed values: "folder", "dataset", "websiteDataset", "externalFile", "apiDataset", "feishu", "yuque", "dingtalk", "externalDataset".
   */
  @JsonProperty("type")
  public String type() {
    return type;
  }

  /**
   * 知识库名称
   */
  @JsonProperty("name")
  public String name() {
    return name;
  }

  /**
   * 知识库简介
   */
  @JsonProperty("intro")
  public String intro() {
    return intro;
  }

  /**
   * 知识库头像，可不传，返回时使用默认图标
   */
  @JsonProperty("avatar")
  public JsonField<String> avatar() {
    return avatar;
  }

  /**
   * 向量模型 ID，不传则使用默认向量模型
   */
  @JsonProperty("vectorModelId")
  public JsonField<String> vectorModelId() {
    return vectorModelId;
  }

  /**
   * 向量模型标识，不传则使用默认向量模型
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("vectorModel")
  public JsonField<String> vectorModel() {
    return vectorModel;
  }

  /**
   * 知识库 Agent 模型 ID，不传则使用默认模型
   */
  @JsonProperty("agentModelId")
  public JsonField<String> agentModelId() {
    return agentModelId;
  }

  /**
   * 知识库 Agent 模型标识，不传则使用默认模型
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("agentModel")
  public JsonField<String> agentModel() {
    return agentModel;
  }

  /**
   * 视觉语言模型 ID；未传沿用默认，null 或空字符串表示不设置
   */
  @JsonProperty("vlmModelId")
  public JsonField<String> vlmModelId() {
    return vlmModelId;
  }

  /**
   * 视觉语言模型标识
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("vlmModel")
  public JsonField<String> vlmModel() {
    return vlmModel;
  }

  /**
   * 音频理解模型 ID；未传或 null/空字符串表示不设置
   */
  @JsonProperty("audioModelId")
  public JsonField<String> audioModelId() {
    return audioModelId;
  }

  /**
   * 视频理解模型 ID；未传或 null/空字符串表示不设置
   */
  @JsonProperty("videoModelId")
  public JsonField<String> videoModelId() {
    return videoModelId;
  }

  /**
   * 第三方知识库服务器配置(API/飞书/语雀/钉钉)
   */
  @JsonProperty("apiDatasetServer")
  public JsonField<DatasetsCreateParamsApiDatasetServer> apiDatasetServer() {
    return apiDatasetServer;
  }

  /**
   * 基于 fastgpt-plugin 的第三方只读知识库配置（仅 type=externalDataset 时必填）
   */
  @JsonProperty("externalDatasetConfig")
  public JsonField<DatasetsCreateParamsExternalDatasetConfig> externalDatasetConfig() {
    return externalDatasetConfig;
  }

  /**
   * 外部文档解析开关(页眉页脚/附录/图片识别/图转表),仅对 customPdfParse 解析路径生效
   */
  @JsonProperty("sangforFileParseConfig")
  public JsonField<DatasetsCreateParamsSangforFileParseConfig> sangforFileParseConfig() {
    return sangforFileParseConfig;
  }

  /**
   * 是否继承父级权限（默认 true）：true = 创建时合并父级权限快照，并跟随父级后续权限变更；false = 独立创建，仅写创建者 owner 权限，不合并父级权限，父级后续权限变更也不再传播到该节点
   */
  @JsonProperty("inheritPermission")
  public JsonField<Boolean> inheritPermission() {
    return inheritPermission;
  }

  public static final class Builder {
    private JsonField<String> parentId = JsonField.ofMissing();
    private String type;
    private String name;
    private String intro;
    private JsonField<String> avatar = JsonField.ofMissing();
    private JsonField<String> vectorModelId = JsonField.ofMissing();
    private JsonField<String> vectorModel = JsonField.ofMissing();
    private JsonField<String> agentModelId = JsonField.ofMissing();
    private JsonField<String> agentModel = JsonField.ofMissing();
    private JsonField<String> vlmModelId = JsonField.ofMissing();
    private JsonField<String> vlmModel = JsonField.ofMissing();
    private JsonField<String> audioModelId = JsonField.ofMissing();
    private JsonField<String> videoModelId = JsonField.ofMissing();
    private JsonField<DatasetsCreateParamsApiDatasetServer> apiDatasetServer = JsonField.ofMissing();
    private JsonField<DatasetsCreateParamsExternalDatasetConfig> externalDatasetConfig = JsonField.ofMissing();
    private JsonField<DatasetsCreateParamsSangforFileParseConfig> sangforFileParseConfig = JsonField.ofMissing();
    private JsonField<Boolean> inheritPermission = JsonField.ofMissing();

    private Builder() {}

    /**
     * 父级文件夹 ID,不传则创建在根目录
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
     * 知识库类型
     * Allowed values: "folder", "dataset", "websiteDataset", "externalFile", "apiDataset", "feishu", "yuque", "dingtalk", "externalDataset".
     */
    public Builder type(String value) {
      this.type = value;
      return this;
    }

    /**
     * 知识库名称
     */
    public Builder name(String value) {
      this.name = value;
      return this;
    }

    /**
     * 知识库简介
     */
    public Builder intro(String value) {
      this.intro = value;
      return this;
    }

    /**
     * 知识库头像，可不传，返回时使用默认图标
     */
    public Builder avatar(String value) {
      this.avatar = JsonField.ofNullable(value);
      return this;
    }

    public Builder avatarField(JsonField<String> field) {
      this.avatar = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder avatarNull() {
      this.avatar = JsonField.ofNull();
      return this;
    }

    public Builder omitAvatar() {
      this.avatar = JsonField.ofMissing();
      return this;
    }

    /**
     * 向量模型 ID，不传则使用默认向量模型
     */
    public Builder vectorModelId(String value) {
      this.vectorModelId = JsonField.ofNullable(value);
      return this;
    }

    public Builder vectorModelIdField(JsonField<String> field) {
      this.vectorModelId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder vectorModelIdNull() {
      this.vectorModelId = JsonField.ofNull();
      return this;
    }

    public Builder omitVectorModelId() {
      this.vectorModelId = JsonField.ofMissing();
      return this;
    }

    /**
     * 向量模型标识，不传则使用默认向量模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    public Builder vectorModel(String value) {
      this.vectorModel = JsonField.ofNullable(value);
      return this;
    }

    @Deprecated
    public Builder vectorModelField(JsonField<String> field) {
      this.vectorModel = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    @Deprecated
    public Builder vectorModelNull() {
      this.vectorModel = JsonField.ofNull();
      return this;
    }

    @Deprecated
    public Builder omitVectorModel() {
      this.vectorModel = JsonField.ofMissing();
      return this;
    }

    /**
     * 知识库 Agent 模型 ID，不传则使用默认模型
     */
    public Builder agentModelId(String value) {
      this.agentModelId = JsonField.ofNullable(value);
      return this;
    }

    public Builder agentModelIdField(JsonField<String> field) {
      this.agentModelId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder agentModelIdNull() {
      this.agentModelId = JsonField.ofNull();
      return this;
    }

    public Builder omitAgentModelId() {
      this.agentModelId = JsonField.ofMissing();
      return this;
    }

    /**
     * 知识库 Agent 模型标识，不传则使用默认模型
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    public Builder agentModel(String value) {
      this.agentModel = JsonField.ofNullable(value);
      return this;
    }

    @Deprecated
    public Builder agentModelField(JsonField<String> field) {
      this.agentModel = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    @Deprecated
    public Builder agentModelNull() {
      this.agentModel = JsonField.ofNull();
      return this;
    }

    @Deprecated
    public Builder omitAgentModel() {
      this.agentModel = JsonField.ofMissing();
      return this;
    }

    /**
     * 视觉语言模型 ID；未传沿用默认，null 或空字符串表示不设置
     */
    public Builder vlmModelId(String value) {
      this.vlmModelId = JsonField.ofNullable(value);
      return this;
    }

    public Builder vlmModelIdField(JsonField<String> field) {
      this.vlmModelId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder vlmModelIdNull() {
      this.vlmModelId = JsonField.ofNull();
      return this;
    }

    public Builder omitVlmModelId() {
      this.vlmModelId = JsonField.ofMissing();
      return this;
    }

    /**
     * 视觉语言模型标识
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    public Builder vlmModel(String value) {
      this.vlmModel = JsonField.ofNullable(value);
      return this;
    }

    @Deprecated
    public Builder vlmModelField(JsonField<String> field) {
      this.vlmModel = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    @Deprecated
    public Builder vlmModelNull() {
      this.vlmModel = JsonField.ofNull();
      return this;
    }

    @Deprecated
    public Builder omitVlmModel() {
      this.vlmModel = JsonField.ofMissing();
      return this;
    }

    /**
     * 音频理解模型 ID；未传或 null/空字符串表示不设置
     */
    public Builder audioModelId(String value) {
      this.audioModelId = JsonField.ofNullable(value);
      return this;
    }

    public Builder audioModelIdField(JsonField<String> field) {
      this.audioModelId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder audioModelIdNull() {
      this.audioModelId = JsonField.ofNull();
      return this;
    }

    public Builder omitAudioModelId() {
      this.audioModelId = JsonField.ofMissing();
      return this;
    }

    /**
     * 视频理解模型 ID；未传或 null/空字符串表示不设置
     */
    public Builder videoModelId(String value) {
      this.videoModelId = JsonField.ofNullable(value);
      return this;
    }

    public Builder videoModelIdField(JsonField<String> field) {
      this.videoModelId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder videoModelIdNull() {
      this.videoModelId = JsonField.ofNull();
      return this;
    }

    public Builder omitVideoModelId() {
      this.videoModelId = JsonField.ofMissing();
      return this;
    }

    /**
     * 第三方知识库服务器配置(API/飞书/语雀/钉钉)
     */
    public Builder apiDatasetServer(DatasetsCreateParamsApiDatasetServer value) {
      this.apiDatasetServer = JsonField.ofNullable(value);
      return this;
    }

    public Builder apiDatasetServerField(JsonField<DatasetsCreateParamsApiDatasetServer> field) {
      this.apiDatasetServer = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder apiDatasetServerNull() {
      this.apiDatasetServer = JsonField.ofNull();
      return this;
    }

    public Builder omitApiDatasetServer() {
      this.apiDatasetServer = JsonField.ofMissing();
      return this;
    }

    /**
     * 基于 fastgpt-plugin 的第三方只读知识库配置（仅 type=externalDataset 时必填）
     */
    public Builder externalDatasetConfig(DatasetsCreateParamsExternalDatasetConfig value) {
      this.externalDatasetConfig = JsonField.ofNullable(value);
      return this;
    }

    public Builder externalDatasetConfigField(JsonField<DatasetsCreateParamsExternalDatasetConfig> field) {
      this.externalDatasetConfig = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder externalDatasetConfigNull() {
      this.externalDatasetConfig = JsonField.ofNull();
      return this;
    }

    public Builder omitExternalDatasetConfig() {
      this.externalDatasetConfig = JsonField.ofMissing();
      return this;
    }

    /**
     * 外部文档解析开关(页眉页脚/附录/图片识别/图转表),仅对 customPdfParse 解析路径生效
     */
    public Builder sangforFileParseConfig(DatasetsCreateParamsSangforFileParseConfig value) {
      this.sangforFileParseConfig = JsonField.ofNullable(value);
      return this;
    }

    public Builder sangforFileParseConfigField(JsonField<DatasetsCreateParamsSangforFileParseConfig> field) {
      this.sangforFileParseConfig = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder sangforFileParseConfigNull() {
      this.sangforFileParseConfig = JsonField.ofNull();
      return this;
    }

    public Builder omitSangforFileParseConfig() {
      this.sangforFileParseConfig = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否继承父级权限（默认 true）：true = 创建时合并父级权限快照，并跟随父级后续权限变更；false = 独立创建，仅写创建者 owner 权限，不合并父级权限，父级后续权限变更也不再传播到该节点
     */
    public Builder inheritPermission(Boolean value) {
      this.inheritPermission = JsonField.ofNullable(value);
      return this;
    }

    public Builder inheritPermissionField(JsonField<Boolean> field) {
      this.inheritPermission = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder inheritPermissionNull() {
      this.inheritPermission = JsonField.ofNull();
      return this;
    }

    public Builder omitInheritPermission() {
      this.inheritPermission = JsonField.ofMissing();
      return this;
    }

    public DatasetsCreateParams build() {
      return new DatasetsCreateParams(this);
    }
  }

  /**
   * API 服务器配置
   */
  public static final class DatasetsCreateParamsApiDatasetServerApiServer {
    @JsonProperty("baseUrl")
    private final String baseUrl;

    @JsonProperty("authorization")
    private final JsonField<String> authorization;

    @JsonProperty("basePath")
    private final JsonField<String> basePath;

    private DatasetsCreateParamsApiDatasetServerApiServer(Builder builder) {
      this.baseUrl = Objects.requireNonNull(builder.baseUrl, "baseUrl must not be null");
      this.authorization = builder.authorization;
      this.basePath = builder.basePath;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.baseUrl = this.baseUrl;
      b.authorization = this.authorization;
      b.basePath = this.basePath;
      return b;
    }

    @JsonProperty("baseUrl")
    public String baseUrl() {
      return baseUrl;
    }

    @JsonProperty("authorization")
    public JsonField<String> authorization() {
      return authorization;
    }

    @JsonProperty("basePath")
    public JsonField<String> basePath() {
      return basePath;
    }

    public static final class Builder {
      private String baseUrl;
      private JsonField<String> authorization = JsonField.ofMissing();
      private JsonField<String> basePath = JsonField.ofMissing();

      private Builder() {}

      public Builder baseUrl(String value) {
        this.baseUrl = value;
        return this;
      }

      public Builder authorization(String value) {
        this.authorization = JsonField.ofNullable(value);
        return this;
      }

      public Builder authorizationField(JsonField<String> field) {
        this.authorization = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder authorizationNull() {
        this.authorization = JsonField.ofNull();
        return this;
      }

      public Builder omitAuthorization() {
        this.authorization = JsonField.ofMissing();
        return this;
      }

      public Builder basePath(String value) {
        this.basePath = JsonField.ofNullable(value);
        return this;
      }

      public Builder basePathField(JsonField<String> field) {
        this.basePath = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder basePathNull() {
        this.basePath = JsonField.ofNull();
        return this;
      }

      public Builder omitBasePath() {
        this.basePath = JsonField.ofMissing();
        return this;
      }

      public DatasetsCreateParamsApiDatasetServerApiServer build() {
        return new DatasetsCreateParamsApiDatasetServerApiServer(this);
      }
    }
  }

  /**
   * 飞书服务器配置
   */
  public static final class DatasetsCreateParamsApiDatasetServerFeishuServer {
    @JsonProperty("appId")
    private final String appId;

    @JsonProperty("appSecret")
    private final JsonField<String> appSecret;

    @JsonProperty("folderToken")
    private final String folderToken;

    private DatasetsCreateParamsApiDatasetServerFeishuServer(Builder builder) {
      this.appId = Objects.requireNonNull(builder.appId, "appId must not be null");
      this.appSecret = builder.appSecret;
      this.folderToken = Objects.requireNonNull(builder.folderToken, "folderToken must not be null");
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.appId = this.appId;
      b.appSecret = this.appSecret;
      b.folderToken = this.folderToken;
      return b;
    }

    @JsonProperty("appId")
    public String appId() {
      return appId;
    }

    @JsonProperty("appSecret")
    public JsonField<String> appSecret() {
      return appSecret;
    }

    @JsonProperty("folderToken")
    public String folderToken() {
      return folderToken;
    }

    public static final class Builder {
      private String appId;
      private JsonField<String> appSecret = JsonField.ofMissing();
      private String folderToken;

      private Builder() {}

      public Builder appId(String value) {
        this.appId = value;
        return this;
      }

      public Builder appSecret(String value) {
        this.appSecret = JsonField.ofNullable(value);
        return this;
      }

      public Builder appSecretField(JsonField<String> field) {
        this.appSecret = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder appSecretNull() {
        this.appSecret = JsonField.ofNull();
        return this;
      }

      public Builder omitAppSecret() {
        this.appSecret = JsonField.ofMissing();
        return this;
      }

      public Builder folderToken(String value) {
        this.folderToken = value;
        return this;
      }

      public DatasetsCreateParamsApiDatasetServerFeishuServer build() {
        return new DatasetsCreateParamsApiDatasetServerFeishuServer(this);
      }
    }
  }

  /**
   * 语雀服务器配置
   */
  public static final class DatasetsCreateParamsApiDatasetServerYuqueServer {
    @JsonProperty("userId")
    private final String userId;

    @JsonProperty("token")
    private final JsonField<String> token;

    @JsonProperty("basePath")
    private final JsonField<String> basePath;

    private DatasetsCreateParamsApiDatasetServerYuqueServer(Builder builder) {
      this.userId = Objects.requireNonNull(builder.userId, "userId must not be null");
      this.token = builder.token;
      this.basePath = builder.basePath;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.userId = this.userId;
      b.token = this.token;
      b.basePath = this.basePath;
      return b;
    }

    @JsonProperty("userId")
    public String userId() {
      return userId;
    }

    @JsonProperty("token")
    public JsonField<String> token() {
      return token;
    }

    @JsonProperty("basePath")
    public JsonField<String> basePath() {
      return basePath;
    }

    public static final class Builder {
      private String userId;
      private JsonField<String> token = JsonField.ofMissing();
      private JsonField<String> basePath = JsonField.ofMissing();

      private Builder() {}

      public Builder userId(String value) {
        this.userId = value;
        return this;
      }

      public Builder token(String value) {
        this.token = JsonField.ofNullable(value);
        return this;
      }

      public Builder tokenField(JsonField<String> field) {
        this.token = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder tokenNull() {
        this.token = JsonField.ofNull();
        return this;
      }

      public Builder omitToken() {
        this.token = JsonField.ofMissing();
        return this;
      }

      public Builder basePath(String value) {
        this.basePath = JsonField.ofNullable(value);
        return this;
      }

      public Builder basePathField(JsonField<String> field) {
        this.basePath = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder basePathNull() {
        this.basePath = JsonField.ofNull();
        return this;
      }

      public Builder omitBasePath() {
        this.basePath = JsonField.ofMissing();
        return this;
      }

      public DatasetsCreateParamsApiDatasetServerYuqueServer build() {
        return new DatasetsCreateParamsApiDatasetServerYuqueServer(this);
      }
    }
  }

  /**
   * 钉钉知识库配置
   */
  public static final class DatasetsCreateParamsApiDatasetServerDingtalkServer {
    @JsonProperty("appKey")
    private final String appKey;

    @JsonProperty("appSecret")
    private final JsonField<String> appSecret;

    @JsonProperty("userId")
    private final String userId;

    @JsonProperty("operatorId")
    private final JsonField<String> operatorId;

    @JsonProperty("workspaceId")
    private final JsonField<String> workspaceId;

    @JsonProperty("rootNodeId")
    private final JsonField<String> rootNodeId;

    @JsonProperty("workspaceName")
    private final JsonField<String> workspaceName;

    private DatasetsCreateParamsApiDatasetServerDingtalkServer(Builder builder) {
      this.appKey = Objects.requireNonNull(builder.appKey, "appKey must not be null");
      this.appSecret = builder.appSecret;
      this.userId = Objects.requireNonNull(builder.userId, "userId must not be null");
      this.operatorId = builder.operatorId;
      this.workspaceId = builder.workspaceId;
      this.rootNodeId = builder.rootNodeId;
      this.workspaceName = builder.workspaceName;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.appKey = this.appKey;
      b.appSecret = this.appSecret;
      b.userId = this.userId;
      b.operatorId = this.operatorId;
      b.workspaceId = this.workspaceId;
      b.rootNodeId = this.rootNodeId;
      b.workspaceName = this.workspaceName;
      return b;
    }

    @JsonProperty("appKey")
    public String appKey() {
      return appKey;
    }

    @JsonProperty("appSecret")
    public JsonField<String> appSecret() {
      return appSecret;
    }

    @JsonProperty("userId")
    public String userId() {
      return userId;
    }

    @JsonProperty("operatorId")
    public JsonField<String> operatorId() {
      return operatorId;
    }

    @JsonProperty("workspaceId")
    public JsonField<String> workspaceId() {
      return workspaceId;
    }

    @JsonProperty("rootNodeId")
    public JsonField<String> rootNodeId() {
      return rootNodeId;
    }

    @JsonProperty("workspaceName")
    public JsonField<String> workspaceName() {
      return workspaceName;
    }

    public static final class Builder {
      private String appKey;
      private JsonField<String> appSecret = JsonField.ofMissing();
      private String userId;
      private JsonField<String> operatorId = JsonField.ofMissing();
      private JsonField<String> workspaceId = JsonField.ofMissing();
      private JsonField<String> rootNodeId = JsonField.ofMissing();
      private JsonField<String> workspaceName = JsonField.ofMissing();

      private Builder() {}

      public Builder appKey(String value) {
        this.appKey = value;
        return this;
      }

      public Builder appSecret(String value) {
        this.appSecret = JsonField.ofNullable(value);
        return this;
      }

      public Builder appSecretField(JsonField<String> field) {
        this.appSecret = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder appSecretNull() {
        this.appSecret = JsonField.ofNull();
        return this;
      }

      public Builder omitAppSecret() {
        this.appSecret = JsonField.ofMissing();
        return this;
      }

      public Builder userId(String value) {
        this.userId = value;
        return this;
      }

      public Builder operatorId(String value) {
        this.operatorId = JsonField.ofNullable(value);
        return this;
      }

      public Builder operatorIdField(JsonField<String> field) {
        this.operatorId = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder operatorIdNull() {
        this.operatorId = JsonField.ofNull();
        return this;
      }

      public Builder omitOperatorId() {
        this.operatorId = JsonField.ofMissing();
        return this;
      }

      public Builder workspaceId(String value) {
        this.workspaceId = JsonField.ofNullable(value);
        return this;
      }

      public Builder workspaceIdField(JsonField<String> field) {
        this.workspaceId = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder workspaceIdNull() {
        this.workspaceId = JsonField.ofNull();
        return this;
      }

      public Builder omitWorkspaceId() {
        this.workspaceId = JsonField.ofMissing();
        return this;
      }

      public Builder rootNodeId(String value) {
        this.rootNodeId = JsonField.ofNullable(value);
        return this;
      }

      public Builder rootNodeIdField(JsonField<String> field) {
        this.rootNodeId = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder rootNodeIdNull() {
        this.rootNodeId = JsonField.ofNull();
        return this;
      }

      public Builder omitRootNodeId() {
        this.rootNodeId = JsonField.ofMissing();
        return this;
      }

      public Builder workspaceName(String value) {
        this.workspaceName = JsonField.ofNullable(value);
        return this;
      }

      public Builder workspaceNameField(JsonField<String> field) {
        this.workspaceName = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder workspaceNameNull() {
        this.workspaceName = JsonField.ofNull();
        return this;
      }

      public Builder omitWorkspaceName() {
        this.workspaceName = JsonField.ofMissing();
        return this;
      }

      public DatasetsCreateParamsApiDatasetServerDingtalkServer build() {
        return new DatasetsCreateParamsApiDatasetServerDingtalkServer(this);
      }
    }
  }

  /**
   * 第三方知识库服务器配置(API/飞书/语雀/钉钉)
   */
  public static final class DatasetsCreateParamsApiDatasetServer {
    @JsonProperty("apiServer")
    private final JsonField<DatasetsCreateParamsApiDatasetServerApiServer> apiServer;

    @JsonProperty("feishuServer")
    private final JsonField<DatasetsCreateParamsApiDatasetServerFeishuServer> feishuServer;

    @JsonProperty("yuqueServer")
    private final JsonField<DatasetsCreateParamsApiDatasetServerYuqueServer> yuqueServer;

    @JsonProperty("dingtalkServer")
    private final JsonField<DatasetsCreateParamsApiDatasetServerDingtalkServer> dingtalkServer;

    @JsonProperty("permissionSync")
    private final JsonField<Boolean> permissionSync;

    private DatasetsCreateParamsApiDatasetServer(Builder builder) {
      this.apiServer = builder.apiServer;
      this.feishuServer = builder.feishuServer;
      this.yuqueServer = builder.yuqueServer;
      this.dingtalkServer = builder.dingtalkServer;
      this.permissionSync = builder.permissionSync;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.apiServer = this.apiServer;
      b.feishuServer = this.feishuServer;
      b.yuqueServer = this.yuqueServer;
      b.dingtalkServer = this.dingtalkServer;
      b.permissionSync = this.permissionSync;
      return b;
    }

    /**
     * API 服务器配置
     */
    @JsonProperty("apiServer")
    public JsonField<DatasetsCreateParamsApiDatasetServerApiServer> apiServer() {
      return apiServer;
    }

    /**
     * 飞书服务器配置
     */
    @JsonProperty("feishuServer")
    public JsonField<DatasetsCreateParamsApiDatasetServerFeishuServer> feishuServer() {
      return feishuServer;
    }

    /**
     * 语雀服务器配置
     */
    @JsonProperty("yuqueServer")
    public JsonField<DatasetsCreateParamsApiDatasetServerYuqueServer> yuqueServer() {
      return yuqueServer;
    }

    /**
     * 钉钉知识库配置
     */
    @JsonProperty("dingtalkServer")
    public JsonField<DatasetsCreateParamsApiDatasetServerDingtalkServer> dingtalkServer() {
      return dingtalkServer;
    }

    /**
     * 外部文件权限同步。仅 custom apiServer 支持；开启即由外部列表全量接管 collection ACL
     */
    @JsonProperty("permissionSync")
    public JsonField<Boolean> permissionSync() {
      return permissionSync;
    }

    public static final class Builder {
      private JsonField<DatasetsCreateParamsApiDatasetServerApiServer> apiServer = JsonField.ofMissing();
      private JsonField<DatasetsCreateParamsApiDatasetServerFeishuServer> feishuServer = JsonField.ofMissing();
      private JsonField<DatasetsCreateParamsApiDatasetServerYuqueServer> yuqueServer = JsonField.ofMissing();
      private JsonField<DatasetsCreateParamsApiDatasetServerDingtalkServer> dingtalkServer = JsonField.ofMissing();
      private JsonField<Boolean> permissionSync = JsonField.ofMissing();

      private Builder() {}

      /**
       * API 服务器配置
       */
      public Builder apiServer(DatasetsCreateParamsApiDatasetServerApiServer value) {
        this.apiServer = JsonField.ofNullable(value);
        return this;
      }

      public Builder apiServerField(JsonField<DatasetsCreateParamsApiDatasetServerApiServer> field) {
        this.apiServer = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder apiServerNull() {
        this.apiServer = JsonField.ofNull();
        return this;
      }

      public Builder omitApiServer() {
        this.apiServer = JsonField.ofMissing();
        return this;
      }

      /**
       * 飞书服务器配置
       */
      public Builder feishuServer(DatasetsCreateParamsApiDatasetServerFeishuServer value) {
        this.feishuServer = JsonField.ofNullable(value);
        return this;
      }

      public Builder feishuServerField(JsonField<DatasetsCreateParamsApiDatasetServerFeishuServer> field) {
        this.feishuServer = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder feishuServerNull() {
        this.feishuServer = JsonField.ofNull();
        return this;
      }

      public Builder omitFeishuServer() {
        this.feishuServer = JsonField.ofMissing();
        return this;
      }

      /**
       * 语雀服务器配置
       */
      public Builder yuqueServer(DatasetsCreateParamsApiDatasetServerYuqueServer value) {
        this.yuqueServer = JsonField.ofNullable(value);
        return this;
      }

      public Builder yuqueServerField(JsonField<DatasetsCreateParamsApiDatasetServerYuqueServer> field) {
        this.yuqueServer = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder yuqueServerNull() {
        this.yuqueServer = JsonField.ofNull();
        return this;
      }

      public Builder omitYuqueServer() {
        this.yuqueServer = JsonField.ofMissing();
        return this;
      }

      /**
       * 钉钉知识库配置
       */
      public Builder dingtalkServer(DatasetsCreateParamsApiDatasetServerDingtalkServer value) {
        this.dingtalkServer = JsonField.ofNullable(value);
        return this;
      }

      public Builder dingtalkServerField(JsonField<DatasetsCreateParamsApiDatasetServerDingtalkServer> field) {
        this.dingtalkServer = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder dingtalkServerNull() {
        this.dingtalkServer = JsonField.ofNull();
        return this;
      }

      public Builder omitDingtalkServer() {
        this.dingtalkServer = JsonField.ofMissing();
        return this;
      }

      /**
       * 外部文件权限同步。仅 custom apiServer 支持；开启即由外部列表全量接管 collection ACL
       */
      public Builder permissionSync(Boolean value) {
        this.permissionSync = JsonField.ofNullable(value);
        return this;
      }

      public Builder permissionSyncField(JsonField<Boolean> field) {
        this.permissionSync = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder permissionSyncNull() {
        this.permissionSync = JsonField.ofNull();
        return this;
      }

      public Builder omitPermissionSync() {
        this.permissionSync = JsonField.ofMissing();
        return this;
      }

      public DatasetsCreateParamsApiDatasetServer build() {
        return new DatasetsCreateParamsApiDatasetServer(this);
      }
    }
  }

  /**
   * 基于 fastgpt-plugin 的第三方只读知识库配置（仅 type=externalDataset 时必填）
   */
  public static final class DatasetsCreateParamsExternalDatasetConfig {
    @JsonProperty("pluginId")
    private final String pluginId;

    @JsonProperty("source")
    private final JsonField<String> source;

    @JsonProperty("remoteDatasetId")
    private final JsonField<String> remoteDatasetId;

    @JsonProperty("remoteDatasetName")
    private final JsonField<String> remoteDatasetName;

    @JsonProperty("secrets")
    private final JsonField<Map<String, Object>> secrets;

    private DatasetsCreateParamsExternalDatasetConfig(Builder builder) {
      this.pluginId = Objects.requireNonNull(builder.pluginId, "pluginId must not be null");
      this.source = builder.source;
      this.remoteDatasetId = builder.remoteDatasetId;
      this.remoteDatasetName = builder.remoteDatasetName;
      this.secrets = builder.secrets;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.pluginId = this.pluginId;
      b.source = this.source;
      b.remoteDatasetId = this.remoteDatasetId;
      b.remoteDatasetName = this.remoteDatasetName;
      b.secrets = this.secrets;
      return b;
    }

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
    public JsonField<String> source() {
      return source;
    }

    /**
     * 远端平台知识库 ID（支持 listDatasets 的插件）
     */
    @JsonProperty("remoteDatasetId")
    public JsonField<String> remoteDatasetId() {
      return remoteDatasetId;
    }

    /**
     * 远端平台知识库名称（仅展示）
     */
    @JsonProperty("remoteDatasetName")
    public JsonField<String> remoteDatasetName() {
      return remoteDatasetName;
    }

    /**
     * 插件实例配置（密文字段入库加密、接口返回脱敏）
     */
    @JsonProperty("secrets")
    public JsonField<Map<String, Object>> secrets() {
      return secrets;
    }

    public static final class Builder {
      private String pluginId;
      private JsonField<String> source = JsonField.ofMissing();
      private JsonField<String> remoteDatasetId = JsonField.ofMissing();
      private JsonField<String> remoteDatasetName = JsonField.ofMissing();
      private JsonField<Map<String, Object>> secrets = JsonField.ofMissing();

      private Builder() {}

      /**
       * 第三方知识库插件 ID
       */
      public Builder pluginId(String value) {
        this.pluginId = value;
        return this;
      }

      /**
       * 插件来源，默认 system
       */
      public Builder source(String value) {
        this.source = JsonField.ofNullable(value);
        return this;
      }

      public Builder sourceField(JsonField<String> field) {
        this.source = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder sourceNull() {
        this.source = JsonField.ofNull();
        return this;
      }

      public Builder omitSource() {
        this.source = JsonField.ofMissing();
        return this;
      }

      /**
       * 远端平台知识库 ID（支持 listDatasets 的插件）
       */
      public Builder remoteDatasetId(String value) {
        this.remoteDatasetId = JsonField.ofNullable(value);
        return this;
      }

      public Builder remoteDatasetIdField(JsonField<String> field) {
        this.remoteDatasetId = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder remoteDatasetIdNull() {
        this.remoteDatasetId = JsonField.ofNull();
        return this;
      }

      public Builder omitRemoteDatasetId() {
        this.remoteDatasetId = JsonField.ofMissing();
        return this;
      }

      /**
       * 远端平台知识库名称（仅展示）
       */
      public Builder remoteDatasetName(String value) {
        this.remoteDatasetName = JsonField.ofNullable(value);
        return this;
      }

      public Builder remoteDatasetNameField(JsonField<String> field) {
        this.remoteDatasetName = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder remoteDatasetNameNull() {
        this.remoteDatasetName = JsonField.ofNull();
        return this;
      }

      public Builder omitRemoteDatasetName() {
        this.remoteDatasetName = JsonField.ofMissing();
        return this;
      }

      /**
       * 插件实例配置（密文字段入库加密、接口返回脱敏）
       */
      public Builder secrets(Map<String, Object> value) {
        this.secrets = value == null ? JsonField.ofNull() : JsonField.of(Collections.unmodifiableMap(new LinkedHashMap<>(value)));
        return this;
      }

      public Builder secretsField(JsonField<Map<String, Object>> field) {
        this.secrets = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder secretsNull() {
        this.secrets = JsonField.ofNull();
        return this;
      }

      public Builder omitSecrets() {
        this.secrets = JsonField.ofMissing();
        return this;
      }

      public DatasetsCreateParamsExternalDatasetConfig build() {
        return new DatasetsCreateParamsExternalDatasetConfig(this);
      }
    }
  }

  /**
   * 外部文档解析开关(页眉页脚/附录/图片识别/图转表),仅对 customPdfParse 解析路径生效
   */
  public static final class DatasetsCreateParamsSangforFileParseConfig {
    @JsonProperty("keep_header_footer")
    private final JsonField<Boolean> keepHeaderFooter;

    @JsonProperty("keep_appendix")
    private final JsonField<Boolean> keepAppendix;

    @JsonProperty("image_analysis")
    private final JsonField<Boolean> imageAnalysis;

    @JsonProperty("chart_analysis")
    private final JsonField<Boolean> chartAnalysis;

    private DatasetsCreateParamsSangforFileParseConfig(Builder builder) {
      this.keepHeaderFooter = builder.keepHeaderFooter;
      this.keepAppendix = builder.keepAppendix;
      this.imageAnalysis = builder.imageAnalysis;
      this.chartAnalysis = builder.chartAnalysis;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.keepHeaderFooter = this.keepHeaderFooter;
      b.keepAppendix = this.keepAppendix;
      b.imageAnalysis = this.imageAnalysis;
      b.chartAnalysis = this.chartAnalysis;
      return b;
    }

    /**
     * 是否保留页眉页脚，默认关闭（删除页眉页脚）
     */
    @JsonProperty("keep_header_footer")
    public JsonField<Boolean> keepHeaderFooter() {
      return keepHeaderFooter;
    }

    /**
     * 是否保留附录，默认开启
     */
    @JsonProperty("keep_appendix")
    public JsonField<Boolean> keepAppendix() {
      return keepAppendix;
    }

    /**
     * 是否保留图片识别（含印章）结果，默认关闭
     */
    @JsonProperty("image_analysis")
    public JsonField<Boolean> imageAnalysis() {
      return imageAnalysis;
    }

    /**
     * 是否保留图表转表格结果（同时保留原图片），默认关闭
     */
    @JsonProperty("chart_analysis")
    public JsonField<Boolean> chartAnalysis() {
      return chartAnalysis;
    }

    public static final class Builder {
      private JsonField<Boolean> keepHeaderFooter = JsonField.ofMissing();
      private JsonField<Boolean> keepAppendix = JsonField.ofMissing();
      private JsonField<Boolean> imageAnalysis = JsonField.ofMissing();
      private JsonField<Boolean> chartAnalysis = JsonField.ofMissing();

      private Builder() {}

      /**
       * 是否保留页眉页脚，默认关闭（删除页眉页脚）
       */
      public Builder keepHeaderFooter(Boolean value) {
        this.keepHeaderFooter = JsonField.ofNullable(value);
        return this;
      }

      public Builder keepHeaderFooterField(JsonField<Boolean> field) {
        this.keepHeaderFooter = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder keepHeaderFooterNull() {
        this.keepHeaderFooter = JsonField.ofNull();
        return this;
      }

      public Builder omitKeepHeaderFooter() {
        this.keepHeaderFooter = JsonField.ofMissing();
        return this;
      }

      /**
       * 是否保留附录，默认开启
       */
      public Builder keepAppendix(Boolean value) {
        this.keepAppendix = JsonField.ofNullable(value);
        return this;
      }

      public Builder keepAppendixField(JsonField<Boolean> field) {
        this.keepAppendix = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder keepAppendixNull() {
        this.keepAppendix = JsonField.ofNull();
        return this;
      }

      public Builder omitKeepAppendix() {
        this.keepAppendix = JsonField.ofMissing();
        return this;
      }

      /**
       * 是否保留图片识别（含印章）结果，默认关闭
       */
      public Builder imageAnalysis(Boolean value) {
        this.imageAnalysis = JsonField.ofNullable(value);
        return this;
      }

      public Builder imageAnalysisField(JsonField<Boolean> field) {
        this.imageAnalysis = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder imageAnalysisNull() {
        this.imageAnalysis = JsonField.ofNull();
        return this;
      }

      public Builder omitImageAnalysis() {
        this.imageAnalysis = JsonField.ofMissing();
        return this;
      }

      /**
       * 是否保留图表转表格结果（同时保留原图片），默认关闭
       */
      public Builder chartAnalysis(Boolean value) {
        this.chartAnalysis = JsonField.ofNullable(value);
        return this;
      }

      public Builder chartAnalysisField(JsonField<Boolean> field) {
        this.chartAnalysis = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder chartAnalysisNull() {
        this.chartAnalysis = JsonField.ofNull();
        return this;
      }

      public Builder omitChartAnalysis() {
        this.chartAnalysis = JsonField.ofMissing();
        return this;
      }

      public DatasetsCreateParamsSangforFileParseConfig build() {
        return new DatasetsCreateParamsSangforFileParseConfig(this);
      }
    }
  }
}
