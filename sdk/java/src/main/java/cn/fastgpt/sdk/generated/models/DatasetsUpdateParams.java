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
 * DatasetsUpdateParams represents request parameters for {@code datasets.update} (PUT /core/dataset/update).
 */
public final class DatasetsUpdateParams {
  @JsonProperty("id")
  private final String id;

  @JsonProperty("parentId")
  private final JsonField<String> parentId;

  @JsonProperty("name")
  private final JsonField<String> name;

  @JsonProperty("avatar")
  private final JsonField<String> avatar;

  @JsonProperty("intro")
  private final JsonField<String> intro;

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

  @JsonProperty("websiteConfig")
  private final JsonField<DatasetsUpdateParamsWebsiteConfig> websiteConfig;

  @JsonProperty("externalReadUrl")
  private final JsonField<String> externalReadUrl;

  @JsonProperty("apiDatasetServer")
  private final JsonField<DatasetsUpdateParamsApiDatasetServer> apiDatasetServer;

  @JsonProperty("externalDatasetConfig")
  private final JsonField<DatasetsUpdateParamsExternalDatasetConfig> externalDatasetConfig;

  @JsonProperty("autoSync")
  private final JsonField<Boolean> autoSync;

  @JsonProperty("syncAll")
  private final JsonField<Boolean> syncAll;

  @JsonProperty("chunkSettings")
  private final JsonField<DatasetsUpdateParamsChunkSettings> chunkSettings;

  @JsonProperty("sangforFileParseConfig")
  private final JsonField<DatasetsUpdateParamsSangforFileParseConfig> sangforFileParseConfig;

  private DatasetsUpdateParams(Builder builder) {
    this.id = Objects.requireNonNull(builder.id, "id must not be null");
    this.parentId = builder.parentId;
    this.name = builder.name;
    this.avatar = builder.avatar;
    this.intro = builder.intro;
    this.agentModelId = builder.agentModelId;
    this.agentModel = builder.agentModel;
    this.vlmModelId = builder.vlmModelId;
    this.vlmModel = builder.vlmModel;
    this.audioModelId = builder.audioModelId;
    this.videoModelId = builder.videoModelId;
    this.websiteConfig = builder.websiteConfig;
    this.externalReadUrl = builder.externalReadUrl;
    this.apiDatasetServer = builder.apiDatasetServer;
    this.externalDatasetConfig = builder.externalDatasetConfig;
    this.autoSync = builder.autoSync;
    this.syncAll = builder.syncAll;
    this.chunkSettings = builder.chunkSettings;
    this.sangforFileParseConfig = builder.sangforFileParseConfig;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.id = this.id;
    b.parentId = this.parentId;
    b.name = this.name;
    b.avatar = this.avatar;
    b.intro = this.intro;
    b.agentModelId = this.agentModelId;
    b.agentModel = this.agentModel;
    b.vlmModelId = this.vlmModelId;
    b.vlmModel = this.vlmModel;
    b.audioModelId = this.audioModelId;
    b.videoModelId = this.videoModelId;
    b.websiteConfig = this.websiteConfig;
    b.externalReadUrl = this.externalReadUrl;
    b.apiDatasetServer = this.apiDatasetServer;
    b.externalDatasetConfig = this.externalDatasetConfig;
    b.autoSync = this.autoSync;
    b.syncAll = this.syncAll;
    b.chunkSettings = this.chunkSettings;
    b.sangforFileParseConfig = this.sangforFileParseConfig;
    return b;
  }

  /**
   * 知识库 ID
   */
  @JsonProperty("id")
  public String id() {
    return id;
  }

  /**
   * 父级文件夹 ID,传 null 表示移动到根目录
   */
  @JsonProperty("parentId")
  public JsonField<String> parentId() {
    return parentId;
  }

  /**
   * 知识库名称
   */
  @JsonProperty("name")
  public JsonField<String> name() {
    return name;
  }

  /**
   * 知识库头像
   */
  @JsonProperty("avatar")
  public JsonField<String> avatar() {
    return avatar;
  }

  /**
   * 知识库简介
   */
  @JsonProperty("intro")
  public JsonField<String> intro() {
    return intro;
  }

  /**
   * 知识库 Agent 模型 ID；未传不修改，不允许清空
   */
  @JsonProperty("agentModelId")
  public JsonField<String> agentModelId() {
    return agentModelId;
  }

  /**
   * 旧版知识库 Agent 模型标识，仅未传 agentModelId 时使用
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("agentModel")
  public JsonField<String> agentModel() {
    return agentModel;
  }

  /**
   * 视觉语言模型 ID；未传不修改，null 或空字符串表示清空
   */
  @JsonProperty("vlmModelId")
  public JsonField<String> vlmModelId() {
    return vlmModelId;
  }

  /**
   * 旧版视觉语言模型标识，仅未传 vlmModelId 时使用；null 或空字符串表示清空
   * @deprecated Deprecated endpoint or field.
   */
  @Deprecated
  @JsonProperty("vlmModel")
  public JsonField<String> vlmModel() {
    return vlmModel;
  }

  /**
   * 音频理解模型 ID；未传不修改，null 或空字符串表示清空
   */
  @JsonProperty("audioModelId")
  public JsonField<String> audioModelId() {
    return audioModelId;
  }

  /**
   * 视频理解模型 ID；未传不修改，null 或空字符串表示清空
   */
  @JsonProperty("videoModelId")
  public JsonField<String> videoModelId() {
    return videoModelId;
  }

  /**
   * 网站知识库配置
   */
  @JsonProperty("websiteConfig")
  public JsonField<DatasetsUpdateParamsWebsiteConfig> websiteConfig() {
    return websiteConfig;
  }

  /**
   * 外部读取 URL
   */
  @JsonProperty("externalReadUrl")
  public JsonField<String> externalReadUrl() {
    return externalReadUrl;
  }

  /**
   * 第三方知识库服务器配置(API/飞书/语雀/钉钉)
   */
  @JsonProperty("apiDatasetServer")
  public JsonField<DatasetsUpdateParamsApiDatasetServer> apiDatasetServer() {
    return apiDatasetServer;
  }

  /**
   * 基于 fastgpt-plugin 的第三方只读知识库配置（脱敏占位符自动保留既有密文）
   */
  @JsonProperty("externalDatasetConfig")
  public JsonField<DatasetsUpdateParamsExternalDatasetConfig> externalDatasetConfig() {
    return externalDatasetConfig;
  }

  /**
   * 是否自动同步
   */
  @JsonProperty("autoSync")
  public JsonField<Boolean> autoSync() {
    return autoSync;
  }

  /**
   * 是否开启第三方知识库整库全量同步（仅 API 知识库生效；开启后会同时恢复库内所有已暂停同步的子目录）
   */
  @JsonProperty("syncAll")
  public JsonField<Boolean> syncAll() {
    return syncAll;
  }

  /**
   * 分块配置
   */
  @JsonProperty("chunkSettings")
  public JsonField<DatasetsUpdateParamsChunkSettings> chunkSettings() {
    return chunkSettings;
  }

  /**
   * 外部文档解析开关(页眉页脚/附录/图片识别/图转表),仅对 customPdfParse 解析路径生效;编辑后仅对新解析的文件生效
   */
  @JsonProperty("sangforFileParseConfig")
  public JsonField<DatasetsUpdateParamsSangforFileParseConfig> sangforFileParseConfig() {
    return sangforFileParseConfig;
  }

  public static final class Builder {
    private String id;
    private JsonField<String> parentId = JsonField.ofMissing();
    private JsonField<String> name = JsonField.ofMissing();
    private JsonField<String> avatar = JsonField.ofMissing();
    private JsonField<String> intro = JsonField.ofMissing();
    private JsonField<String> agentModelId = JsonField.ofMissing();
    private JsonField<String> agentModel = JsonField.ofMissing();
    private JsonField<String> vlmModelId = JsonField.ofMissing();
    private JsonField<String> vlmModel = JsonField.ofMissing();
    private JsonField<String> audioModelId = JsonField.ofMissing();
    private JsonField<String> videoModelId = JsonField.ofMissing();
    private JsonField<DatasetsUpdateParamsWebsiteConfig> websiteConfig = JsonField.ofMissing();
    private JsonField<String> externalReadUrl = JsonField.ofMissing();
    private JsonField<DatasetsUpdateParamsApiDatasetServer> apiDatasetServer = JsonField.ofMissing();
    private JsonField<DatasetsUpdateParamsExternalDatasetConfig> externalDatasetConfig = JsonField.ofMissing();
    private JsonField<Boolean> autoSync = JsonField.ofMissing();
    private JsonField<Boolean> syncAll = JsonField.ofMissing();
    private JsonField<DatasetsUpdateParamsChunkSettings> chunkSettings = JsonField.ofMissing();
    private JsonField<DatasetsUpdateParamsSangforFileParseConfig> sangforFileParseConfig = JsonField.ofMissing();

    private Builder() {}

    /**
     * 知识库 ID
     */
    public Builder id(String value) {
      this.id = value;
      return this;
    }

    /**
     * 父级文件夹 ID,传 null 表示移动到根目录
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
     * 知识库名称
     */
    public Builder name(String value) {
      this.name = JsonField.ofNullable(value);
      return this;
    }

    public Builder nameField(JsonField<String> field) {
      this.name = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder nameNull() {
      this.name = JsonField.ofNull();
      return this;
    }

    public Builder omitName() {
      this.name = JsonField.ofMissing();
      return this;
    }

    /**
     * 知识库头像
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
     * 知识库简介
     */
    public Builder intro(String value) {
      this.intro = JsonField.ofNullable(value);
      return this;
    }

    public Builder introField(JsonField<String> field) {
      this.intro = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder introNull() {
      this.intro = JsonField.ofNull();
      return this;
    }

    public Builder omitIntro() {
      this.intro = JsonField.ofMissing();
      return this;
    }

    /**
     * 知识库 Agent 模型 ID；未传不修改，不允许清空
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
     * 旧版知识库 Agent 模型标识，仅未传 agentModelId 时使用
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
     * 视觉语言模型 ID；未传不修改，null 或空字符串表示清空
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
     * 旧版视觉语言模型标识，仅未传 vlmModelId 时使用；null 或空字符串表示清空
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
     * 音频理解模型 ID；未传不修改，null 或空字符串表示清空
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
     * 视频理解模型 ID；未传不修改，null 或空字符串表示清空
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
     * 网站知识库配置
     */
    public Builder websiteConfig(DatasetsUpdateParamsWebsiteConfig value) {
      this.websiteConfig = JsonField.ofNullable(value);
      return this;
    }

    public Builder websiteConfigField(JsonField<DatasetsUpdateParamsWebsiteConfig> field) {
      this.websiteConfig = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder websiteConfigNull() {
      this.websiteConfig = JsonField.ofNull();
      return this;
    }

    public Builder omitWebsiteConfig() {
      this.websiteConfig = JsonField.ofMissing();
      return this;
    }

    /**
     * 外部读取 URL
     */
    public Builder externalReadUrl(String value) {
      this.externalReadUrl = JsonField.ofNullable(value);
      return this;
    }

    public Builder externalReadUrlField(JsonField<String> field) {
      this.externalReadUrl = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder externalReadUrlNull() {
      this.externalReadUrl = JsonField.ofNull();
      return this;
    }

    public Builder omitExternalReadUrl() {
      this.externalReadUrl = JsonField.ofMissing();
      return this;
    }

    /**
     * 第三方知识库服务器配置(API/飞书/语雀/钉钉)
     */
    public Builder apiDatasetServer(DatasetsUpdateParamsApiDatasetServer value) {
      this.apiDatasetServer = JsonField.ofNullable(value);
      return this;
    }

    public Builder apiDatasetServerField(JsonField<DatasetsUpdateParamsApiDatasetServer> field) {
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
     * 基于 fastgpt-plugin 的第三方只读知识库配置（脱敏占位符自动保留既有密文）
     */
    public Builder externalDatasetConfig(DatasetsUpdateParamsExternalDatasetConfig value) {
      this.externalDatasetConfig = JsonField.ofNullable(value);
      return this;
    }

    public Builder externalDatasetConfigField(JsonField<DatasetsUpdateParamsExternalDatasetConfig> field) {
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
     * 是否自动同步
     */
    public Builder autoSync(Boolean value) {
      this.autoSync = JsonField.ofNullable(value);
      return this;
    }

    public Builder autoSyncField(JsonField<Boolean> field) {
      this.autoSync = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder autoSyncNull() {
      this.autoSync = JsonField.ofNull();
      return this;
    }

    public Builder omitAutoSync() {
      this.autoSync = JsonField.ofMissing();
      return this;
    }

    /**
     * 是否开启第三方知识库整库全量同步（仅 API 知识库生效；开启后会同时恢复库内所有已暂停同步的子目录）
     */
    public Builder syncAll(Boolean value) {
      this.syncAll = JsonField.ofNullable(value);
      return this;
    }

    public Builder syncAllField(JsonField<Boolean> field) {
      this.syncAll = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder syncAllNull() {
      this.syncAll = JsonField.ofNull();
      return this;
    }

    public Builder omitSyncAll() {
      this.syncAll = JsonField.ofMissing();
      return this;
    }

    /**
     * 分块配置
     */
    public Builder chunkSettings(DatasetsUpdateParamsChunkSettings value) {
      this.chunkSettings = JsonField.ofNullable(value);
      return this;
    }

    public Builder chunkSettingsField(JsonField<DatasetsUpdateParamsChunkSettings> field) {
      this.chunkSettings = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder chunkSettingsNull() {
      this.chunkSettings = JsonField.ofNull();
      return this;
    }

    public Builder omitChunkSettings() {
      this.chunkSettings = JsonField.ofMissing();
      return this;
    }

    /**
     * 外部文档解析开关(页眉页脚/附录/图片识别/图转表),仅对 customPdfParse 解析路径生效;编辑后仅对新解析的文件生效
     */
    public Builder sangforFileParseConfig(DatasetsUpdateParamsSangforFileParseConfig value) {
      this.sangforFileParseConfig = JsonField.ofNullable(value);
      return this;
    }

    public Builder sangforFileParseConfigField(JsonField<DatasetsUpdateParamsSangforFileParseConfig> field) {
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

    public DatasetsUpdateParams build() {
      return new DatasetsUpdateParams(this);
    }
  }

  /**
   * 网站知识库配置
   */
  public static final class DatasetsUpdateParamsWebsiteConfig {
    @JsonProperty("url")
    private final String url;

    @JsonProperty("selector")
    private final String selector;

    @JsonProperty("saveUrlPrefix")
    private final JsonField<String> saveUrlPrefix;

    private DatasetsUpdateParamsWebsiteConfig(Builder builder) {
      this.url = Objects.requireNonNull(builder.url, "url must not be null");
      this.selector = Objects.requireNonNull(builder.selector, "selector must not be null");
      this.saveUrlPrefix = builder.saveUrlPrefix;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.url = this.url;
      b.selector = this.selector;
      b.saveUrlPrefix = this.saveUrlPrefix;
      return b;
    }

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
     * 仅保存指定地址及其子页面，仍抓取同域链接。省略时保留原配置，传 null 关闭限制
     */
    @JsonProperty("saveUrlPrefix")
    public JsonField<String> saveUrlPrefix() {
      return saveUrlPrefix;
    }

    public static final class Builder {
      private String url;
      private String selector;
      private JsonField<String> saveUrlPrefix = JsonField.ofMissing();

      private Builder() {}

      /**
       * 网站 URL
       */
      public Builder url(String value) {
        this.url = value;
        return this;
      }

      /**
       * 网站选择器
       */
      public Builder selector(String value) {
        this.selector = value;
        return this;
      }

      /**
       * 仅保存指定地址及其子页面，仍抓取同域链接。省略时保留原配置，传 null 关闭限制
       */
      public Builder saveUrlPrefix(String value) {
        this.saveUrlPrefix = JsonField.ofNullable(value);
        return this;
      }

      public Builder saveUrlPrefixField(JsonField<String> field) {
        this.saveUrlPrefix = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder saveUrlPrefixNull() {
        this.saveUrlPrefix = JsonField.ofNull();
        return this;
      }

      public Builder omitSaveUrlPrefix() {
        this.saveUrlPrefix = JsonField.ofMissing();
        return this;
      }

      public DatasetsUpdateParamsWebsiteConfig build() {
        return new DatasetsUpdateParamsWebsiteConfig(this);
      }
    }
  }

  /**
   * API 服务器配置
   */
  public static final class DatasetsUpdateParamsApiDatasetServerApiServer {
    @JsonProperty("baseUrl")
    private final String baseUrl;

    @JsonProperty("authorization")
    private final JsonField<String> authorization;

    @JsonProperty("basePath")
    private final JsonField<String> basePath;

    private DatasetsUpdateParamsApiDatasetServerApiServer(Builder builder) {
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

      public DatasetsUpdateParamsApiDatasetServerApiServer build() {
        return new DatasetsUpdateParamsApiDatasetServerApiServer(this);
      }
    }
  }

  /**
   * 飞书服务器配置
   */
  public static final class DatasetsUpdateParamsApiDatasetServerFeishuServer {
    @JsonProperty("appId")
    private final String appId;

    @JsonProperty("appSecret")
    private final JsonField<String> appSecret;

    @JsonProperty("folderToken")
    private final String folderToken;

    private DatasetsUpdateParamsApiDatasetServerFeishuServer(Builder builder) {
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

      public DatasetsUpdateParamsApiDatasetServerFeishuServer build() {
        return new DatasetsUpdateParamsApiDatasetServerFeishuServer(this);
      }
    }
  }

  /**
   * 语雀服务器配置
   */
  public static final class DatasetsUpdateParamsApiDatasetServerYuqueServer {
    @JsonProperty("userId")
    private final String userId;

    @JsonProperty("token")
    private final JsonField<String> token;

    @JsonProperty("basePath")
    private final JsonField<String> basePath;

    private DatasetsUpdateParamsApiDatasetServerYuqueServer(Builder builder) {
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

      public DatasetsUpdateParamsApiDatasetServerYuqueServer build() {
        return new DatasetsUpdateParamsApiDatasetServerYuqueServer(this);
      }
    }
  }

  /**
   * 钉钉知识库配置
   */
  public static final class DatasetsUpdateParamsApiDatasetServerDingtalkServer {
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

    private DatasetsUpdateParamsApiDatasetServerDingtalkServer(Builder builder) {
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

      public DatasetsUpdateParamsApiDatasetServerDingtalkServer build() {
        return new DatasetsUpdateParamsApiDatasetServerDingtalkServer(this);
      }
    }
  }

  /**
   * 第三方知识库服务器配置(API/飞书/语雀/钉钉)
   */
  public static final class DatasetsUpdateParamsApiDatasetServer {
    @JsonProperty("apiServer")
    private final JsonField<DatasetsUpdateParamsApiDatasetServerApiServer> apiServer;

    @JsonProperty("feishuServer")
    private final JsonField<DatasetsUpdateParamsApiDatasetServerFeishuServer> feishuServer;

    @JsonProperty("yuqueServer")
    private final JsonField<DatasetsUpdateParamsApiDatasetServerYuqueServer> yuqueServer;

    @JsonProperty("dingtalkServer")
    private final JsonField<DatasetsUpdateParamsApiDatasetServerDingtalkServer> dingtalkServer;

    @JsonProperty("permissionSync")
    private final JsonField<Boolean> permissionSync;

    private DatasetsUpdateParamsApiDatasetServer(Builder builder) {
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
    public JsonField<DatasetsUpdateParamsApiDatasetServerApiServer> apiServer() {
      return apiServer;
    }

    /**
     * 飞书服务器配置
     */
    @JsonProperty("feishuServer")
    public JsonField<DatasetsUpdateParamsApiDatasetServerFeishuServer> feishuServer() {
      return feishuServer;
    }

    /**
     * 语雀服务器配置
     */
    @JsonProperty("yuqueServer")
    public JsonField<DatasetsUpdateParamsApiDatasetServerYuqueServer> yuqueServer() {
      return yuqueServer;
    }

    /**
     * 钉钉知识库配置
     */
    @JsonProperty("dingtalkServer")
    public JsonField<DatasetsUpdateParamsApiDatasetServerDingtalkServer> dingtalkServer() {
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
      private JsonField<DatasetsUpdateParamsApiDatasetServerApiServer> apiServer = JsonField.ofMissing();
      private JsonField<DatasetsUpdateParamsApiDatasetServerFeishuServer> feishuServer = JsonField.ofMissing();
      private JsonField<DatasetsUpdateParamsApiDatasetServerYuqueServer> yuqueServer = JsonField.ofMissing();
      private JsonField<DatasetsUpdateParamsApiDatasetServerDingtalkServer> dingtalkServer = JsonField.ofMissing();
      private JsonField<Boolean> permissionSync = JsonField.ofMissing();

      private Builder() {}

      /**
       * API 服务器配置
       */
      public Builder apiServer(DatasetsUpdateParamsApiDatasetServerApiServer value) {
        this.apiServer = JsonField.ofNullable(value);
        return this;
      }

      public Builder apiServerField(JsonField<DatasetsUpdateParamsApiDatasetServerApiServer> field) {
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
      public Builder feishuServer(DatasetsUpdateParamsApiDatasetServerFeishuServer value) {
        this.feishuServer = JsonField.ofNullable(value);
        return this;
      }

      public Builder feishuServerField(JsonField<DatasetsUpdateParamsApiDatasetServerFeishuServer> field) {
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
      public Builder yuqueServer(DatasetsUpdateParamsApiDatasetServerYuqueServer value) {
        this.yuqueServer = JsonField.ofNullable(value);
        return this;
      }

      public Builder yuqueServerField(JsonField<DatasetsUpdateParamsApiDatasetServerYuqueServer> field) {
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
      public Builder dingtalkServer(DatasetsUpdateParamsApiDatasetServerDingtalkServer value) {
        this.dingtalkServer = JsonField.ofNullable(value);
        return this;
      }

      public Builder dingtalkServerField(JsonField<DatasetsUpdateParamsApiDatasetServerDingtalkServer> field) {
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

      public DatasetsUpdateParamsApiDatasetServer build() {
        return new DatasetsUpdateParamsApiDatasetServer(this);
      }
    }
  }

  /**
   * 基于 fastgpt-plugin 的第三方只读知识库配置（脱敏占位符自动保留既有密文）
   */
  public static final class DatasetsUpdateParamsExternalDatasetConfig {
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

    private DatasetsUpdateParamsExternalDatasetConfig(Builder builder) {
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

      public DatasetsUpdateParamsExternalDatasetConfig build() {
        return new DatasetsUpdateParamsExternalDatasetConfig(this);
      }
    }
  }

  /**
   * 分块配置
   */
  public static final class DatasetsUpdateParamsChunkSettings {
    @JsonProperty("trainingType")
    private final JsonField<String> trainingType;

    @JsonProperty("chunkTriggerType")
    private final JsonField<String> chunkTriggerType;

    @JsonProperty("chunkTriggerMinSize")
    private final JsonField<Double> chunkTriggerMinSize;

    @JsonProperty("dataEnhanceCollectionName")
    private final JsonField<Boolean> dataEnhanceCollectionName;

    @JsonProperty("imageIndex")
    private final JsonField<Boolean> imageIndex;

    @JsonProperty("autoIndexes")
    private final JsonField<Boolean> autoIndexes;

    @JsonProperty("indexPrefixTitle")
    private final JsonField<Boolean> indexPrefixTitle;

    @JsonProperty("chunkSettingMode")
    private final JsonField<String> chunkSettingMode;

    @JsonProperty("chunkSplitMode")
    private final JsonField<String> chunkSplitMode;

    @JsonProperty("paragraphChunkAIMode")
    private final JsonField<String> paragraphChunkAiMode;

    @JsonProperty("paragraphChunkDeep")
    private final JsonField<Double> paragraphChunkDeep;

    @JsonProperty("paragraphChunkMinSize")
    private final JsonField<Double> paragraphChunkMinSize;

    @JsonProperty("chunkSize")
    private final JsonField<Double> chunkSize;

    @JsonProperty("chunkSplitter")
    private final JsonField<String> chunkSplitter;

    @JsonProperty("indexSize")
    private final JsonField<Double> indexSize;

    @JsonProperty("qaPrompt")
    private final JsonField<String> qaPrompt;

    private DatasetsUpdateParamsChunkSettings(Builder builder) {
      this.trainingType = builder.trainingType;
      this.chunkTriggerType = builder.chunkTriggerType;
      this.chunkTriggerMinSize = builder.chunkTriggerMinSize;
      this.dataEnhanceCollectionName = builder.dataEnhanceCollectionName;
      this.imageIndex = builder.imageIndex;
      this.autoIndexes = builder.autoIndexes;
      this.indexPrefixTitle = builder.indexPrefixTitle;
      this.chunkSettingMode = builder.chunkSettingMode;
      this.chunkSplitMode = builder.chunkSplitMode;
      this.paragraphChunkAiMode = builder.paragraphChunkAiMode;
      this.paragraphChunkDeep = builder.paragraphChunkDeep;
      this.paragraphChunkMinSize = builder.paragraphChunkMinSize;
      this.chunkSize = builder.chunkSize;
      this.chunkSplitter = builder.chunkSplitter;
      this.indexSize = builder.indexSize;
      this.qaPrompt = builder.qaPrompt;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.trainingType = this.trainingType;
      b.chunkTriggerType = this.chunkTriggerType;
      b.chunkTriggerMinSize = this.chunkTriggerMinSize;
      b.dataEnhanceCollectionName = this.dataEnhanceCollectionName;
      b.imageIndex = this.imageIndex;
      b.autoIndexes = this.autoIndexes;
      b.indexPrefixTitle = this.indexPrefixTitle;
      b.chunkSettingMode = this.chunkSettingMode;
      b.chunkSplitMode = this.chunkSplitMode;
      b.paragraphChunkAiMode = this.paragraphChunkAiMode;
      b.paragraphChunkDeep = this.paragraphChunkDeep;
      b.paragraphChunkMinSize = this.paragraphChunkMinSize;
      b.chunkSize = this.chunkSize;
      b.chunkSplitter = this.chunkSplitter;
      b.indexSize = this.indexSize;
      b.qaPrompt = this.qaPrompt;
      return b;
    }

    /**
     * 训练类型
     * Allowed values: "chunk", "qa", "imageParse", "backup", "template", "auto".
     */
    @JsonProperty("trainingType")
    public JsonField<String> trainingType() {
      return trainingType;
    }

    /**
     * 分块触发时机
     * Allowed values: "minSize", "forceChunk", "maxSize".
     */
    @JsonProperty("chunkTriggerType")
    public JsonField<String> chunkTriggerType() {
      return chunkTriggerType;
    }

    /**
     * 分块触发最小大小
     */
    @JsonProperty("chunkTriggerMinSize")
    public JsonField<Double> chunkTriggerMinSize() {
      return chunkTriggerMinSize;
    }

    /**
     * 增加集合名到分块里
     */
    @JsonProperty("dataEnhanceCollectionName")
    public JsonField<Boolean> dataEnhanceCollectionName() {
      return dataEnhanceCollectionName;
    }

    /**
     * 图片索引
     */
    @JsonProperty("imageIndex")
    public JsonField<Boolean> imageIndex() {
      return imageIndex;
    }

    /**
     * 自动生成索引
     */
    @JsonProperty("autoIndexes")
    public JsonField<Boolean> autoIndexes() {
      return autoIndexes;
    }

    /**
     * 索引前缀标题
     */
    @JsonProperty("indexPrefixTitle")
    public JsonField<Boolean> indexPrefixTitle() {
      return indexPrefixTitle;
    }

    /**
     * 系统参数/自定义参数
     * Allowed values: "auto", "custom", "intelligent".
     */
    @JsonProperty("chunkSettingMode")
    public JsonField<String> chunkSettingMode() {
      return chunkSettingMode;
    }

    /**
     * 分块拆分模式
     * Allowed values: "paragraph", "size", "char".
     */
    @JsonProperty("chunkSplitMode")
    public JsonField<String> chunkSplitMode() {
      return chunkSplitMode;
    }

    /**
     * 段落分块 AI 模式
     * Allowed values: "auto", "force", "forbid".
     */
    @JsonProperty("paragraphChunkAIMode")
    public JsonField<String> paragraphChunkAiMode() {
      return paragraphChunkAiMode;
    }

    /**
     * 段落分块深度
     */
    @JsonProperty("paragraphChunkDeep")
    public JsonField<Double> paragraphChunkDeep() {
      return paragraphChunkDeep;
    }

    /**
     * 段落分块最小大小
     */
    @JsonProperty("paragraphChunkMinSize")
    public JsonField<Double> paragraphChunkMinSize() {
      return paragraphChunkMinSize;
    }

    /**
     * 分块大小
     */
    @JsonProperty("chunkSize")
    public JsonField<Double> chunkSize() {
      return chunkSize;
    }

    /**
     * 自定义最高优先分割符号
     */
    @JsonProperty("chunkSplitter")
    public JsonField<String> chunkSplitter() {
      return chunkSplitter;
    }

    /**
     * 索引大小
     */
    @JsonProperty("indexSize")
    public JsonField<Double> indexSize() {
      return indexSize;
    }

    /**
     * QA 拆分提示词
     */
    @JsonProperty("qaPrompt")
    public JsonField<String> qaPrompt() {
      return qaPrompt;
    }

    public static final class Builder {
      private JsonField<String> trainingType = JsonField.ofMissing();
      private JsonField<String> chunkTriggerType = JsonField.ofMissing();
      private JsonField<Double> chunkTriggerMinSize = JsonField.ofMissing();
      private JsonField<Boolean> dataEnhanceCollectionName = JsonField.ofMissing();
      private JsonField<Boolean> imageIndex = JsonField.ofMissing();
      private JsonField<Boolean> autoIndexes = JsonField.ofMissing();
      private JsonField<Boolean> indexPrefixTitle = JsonField.ofMissing();
      private JsonField<String> chunkSettingMode = JsonField.ofMissing();
      private JsonField<String> chunkSplitMode = JsonField.ofMissing();
      private JsonField<String> paragraphChunkAiMode = JsonField.ofMissing();
      private JsonField<Double> paragraphChunkDeep = JsonField.ofMissing();
      private JsonField<Double> paragraphChunkMinSize = JsonField.ofMissing();
      private JsonField<Double> chunkSize = JsonField.ofMissing();
      private JsonField<String> chunkSplitter = JsonField.ofMissing();
      private JsonField<Double> indexSize = JsonField.ofMissing();
      private JsonField<String> qaPrompt = JsonField.ofMissing();

      private Builder() {}

      /**
       * 训练类型
       * Allowed values: "chunk", "qa", "imageParse", "backup", "template", "auto".
       */
      public Builder trainingType(String value) {
        this.trainingType = JsonField.ofNullable(value);
        return this;
      }

      public Builder trainingTypeField(JsonField<String> field) {
        this.trainingType = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder trainingTypeNull() {
        this.trainingType = JsonField.ofNull();
        return this;
      }

      public Builder omitTrainingType() {
        this.trainingType = JsonField.ofMissing();
        return this;
      }

      /**
       * 分块触发时机
       * Allowed values: "minSize", "forceChunk", "maxSize".
       */
      public Builder chunkTriggerType(String value) {
        this.chunkTriggerType = JsonField.ofNullable(value);
        return this;
      }

      public Builder chunkTriggerTypeField(JsonField<String> field) {
        this.chunkTriggerType = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder chunkTriggerTypeNull() {
        this.chunkTriggerType = JsonField.ofNull();
        return this;
      }

      public Builder omitChunkTriggerType() {
        this.chunkTriggerType = JsonField.ofMissing();
        return this;
      }

      /**
       * 分块触发最小大小
       */
      public Builder chunkTriggerMinSize(Double value) {
        this.chunkTriggerMinSize = JsonField.ofNullable(value);
        return this;
      }

      public Builder chunkTriggerMinSizeField(JsonField<Double> field) {
        this.chunkTriggerMinSize = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder chunkTriggerMinSizeNull() {
        this.chunkTriggerMinSize = JsonField.ofNull();
        return this;
      }

      public Builder omitChunkTriggerMinSize() {
        this.chunkTriggerMinSize = JsonField.ofMissing();
        return this;
      }

      /**
       * 增加集合名到分块里
       */
      public Builder dataEnhanceCollectionName(Boolean value) {
        this.dataEnhanceCollectionName = JsonField.ofNullable(value);
        return this;
      }

      public Builder dataEnhanceCollectionNameField(JsonField<Boolean> field) {
        this.dataEnhanceCollectionName = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder dataEnhanceCollectionNameNull() {
        this.dataEnhanceCollectionName = JsonField.ofNull();
        return this;
      }

      public Builder omitDataEnhanceCollectionName() {
        this.dataEnhanceCollectionName = JsonField.ofMissing();
        return this;
      }

      /**
       * 图片索引
       */
      public Builder imageIndex(Boolean value) {
        this.imageIndex = JsonField.ofNullable(value);
        return this;
      }

      public Builder imageIndexField(JsonField<Boolean> field) {
        this.imageIndex = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder imageIndexNull() {
        this.imageIndex = JsonField.ofNull();
        return this;
      }

      public Builder omitImageIndex() {
        this.imageIndex = JsonField.ofMissing();
        return this;
      }

      /**
       * 自动生成索引
       */
      public Builder autoIndexes(Boolean value) {
        this.autoIndexes = JsonField.ofNullable(value);
        return this;
      }

      public Builder autoIndexesField(JsonField<Boolean> field) {
        this.autoIndexes = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder autoIndexesNull() {
        this.autoIndexes = JsonField.ofNull();
        return this;
      }

      public Builder omitAutoIndexes() {
        this.autoIndexes = JsonField.ofMissing();
        return this;
      }

      /**
       * 索引前缀标题
       */
      public Builder indexPrefixTitle(Boolean value) {
        this.indexPrefixTitle = JsonField.ofNullable(value);
        return this;
      }

      public Builder indexPrefixTitleField(JsonField<Boolean> field) {
        this.indexPrefixTitle = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder indexPrefixTitleNull() {
        this.indexPrefixTitle = JsonField.ofNull();
        return this;
      }

      public Builder omitIndexPrefixTitle() {
        this.indexPrefixTitle = JsonField.ofMissing();
        return this;
      }

      /**
       * 系统参数/自定义参数
       * Allowed values: "auto", "custom", "intelligent".
       */
      public Builder chunkSettingMode(String value) {
        this.chunkSettingMode = JsonField.ofNullable(value);
        return this;
      }

      public Builder chunkSettingModeField(JsonField<String> field) {
        this.chunkSettingMode = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder chunkSettingModeNull() {
        this.chunkSettingMode = JsonField.ofNull();
        return this;
      }

      public Builder omitChunkSettingMode() {
        this.chunkSettingMode = JsonField.ofMissing();
        return this;
      }

      /**
       * 分块拆分模式
       * Allowed values: "paragraph", "size", "char".
       */
      public Builder chunkSplitMode(String value) {
        this.chunkSplitMode = JsonField.ofNullable(value);
        return this;
      }

      public Builder chunkSplitModeField(JsonField<String> field) {
        this.chunkSplitMode = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder chunkSplitModeNull() {
        this.chunkSplitMode = JsonField.ofNull();
        return this;
      }

      public Builder omitChunkSplitMode() {
        this.chunkSplitMode = JsonField.ofMissing();
        return this;
      }

      /**
       * 段落分块 AI 模式
       * Allowed values: "auto", "force", "forbid".
       */
      public Builder paragraphChunkAiMode(String value) {
        this.paragraphChunkAiMode = JsonField.ofNullable(value);
        return this;
      }

      public Builder paragraphChunkAiModeField(JsonField<String> field) {
        this.paragraphChunkAiMode = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder paragraphChunkAiModeNull() {
        this.paragraphChunkAiMode = JsonField.ofNull();
        return this;
      }

      public Builder omitParagraphChunkAiMode() {
        this.paragraphChunkAiMode = JsonField.ofMissing();
        return this;
      }

      /**
       * 段落分块深度
       */
      public Builder paragraphChunkDeep(Double value) {
        this.paragraphChunkDeep = JsonField.ofNullable(value);
        return this;
      }

      public Builder paragraphChunkDeepField(JsonField<Double> field) {
        this.paragraphChunkDeep = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder paragraphChunkDeepNull() {
        this.paragraphChunkDeep = JsonField.ofNull();
        return this;
      }

      public Builder omitParagraphChunkDeep() {
        this.paragraphChunkDeep = JsonField.ofMissing();
        return this;
      }

      /**
       * 段落分块最小大小
       */
      public Builder paragraphChunkMinSize(Double value) {
        this.paragraphChunkMinSize = JsonField.ofNullable(value);
        return this;
      }

      public Builder paragraphChunkMinSizeField(JsonField<Double> field) {
        this.paragraphChunkMinSize = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder paragraphChunkMinSizeNull() {
        this.paragraphChunkMinSize = JsonField.ofNull();
        return this;
      }

      public Builder omitParagraphChunkMinSize() {
        this.paragraphChunkMinSize = JsonField.ofMissing();
        return this;
      }

      /**
       * 分块大小
       */
      public Builder chunkSize(Double value) {
        this.chunkSize = JsonField.ofNullable(value);
        return this;
      }

      public Builder chunkSizeField(JsonField<Double> field) {
        this.chunkSize = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder chunkSizeNull() {
        this.chunkSize = JsonField.ofNull();
        return this;
      }

      public Builder omitChunkSize() {
        this.chunkSize = JsonField.ofMissing();
        return this;
      }

      /**
       * 自定义最高优先分割符号
       */
      public Builder chunkSplitter(String value) {
        this.chunkSplitter = JsonField.ofNullable(value);
        return this;
      }

      public Builder chunkSplitterField(JsonField<String> field) {
        this.chunkSplitter = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder chunkSplitterNull() {
        this.chunkSplitter = JsonField.ofNull();
        return this;
      }

      public Builder omitChunkSplitter() {
        this.chunkSplitter = JsonField.ofMissing();
        return this;
      }

      /**
       * 索引大小
       */
      public Builder indexSize(Double value) {
        this.indexSize = JsonField.ofNullable(value);
        return this;
      }

      public Builder indexSizeField(JsonField<Double> field) {
        this.indexSize = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder indexSizeNull() {
        this.indexSize = JsonField.ofNull();
        return this;
      }

      public Builder omitIndexSize() {
        this.indexSize = JsonField.ofMissing();
        return this;
      }

      /**
       * QA 拆分提示词
       */
      public Builder qaPrompt(String value) {
        this.qaPrompt = JsonField.ofNullable(value);
        return this;
      }

      public Builder qaPromptField(JsonField<String> field) {
        this.qaPrompt = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder qaPromptNull() {
        this.qaPrompt = JsonField.ofNull();
        return this;
      }

      public Builder omitQaPrompt() {
        this.qaPrompt = JsonField.ofMissing();
        return this;
      }

      public DatasetsUpdateParamsChunkSettings build() {
        return new DatasetsUpdateParamsChunkSettings(this);
      }
    }
  }

  /**
   * 外部文档解析开关(页眉页脚/附录/图片识别/图转表),仅对 customPdfParse 解析路径生效;编辑后仅对新解析的文件生效
   */
  public static final class DatasetsUpdateParamsSangforFileParseConfig {
    @JsonProperty("keep_header_footer")
    private final JsonField<Boolean> keepHeaderFooter;

    @JsonProperty("keep_appendix")
    private final JsonField<Boolean> keepAppendix;

    @JsonProperty("image_analysis")
    private final JsonField<Boolean> imageAnalysis;

    @JsonProperty("chart_analysis")
    private final JsonField<Boolean> chartAnalysis;

    private DatasetsUpdateParamsSangforFileParseConfig(Builder builder) {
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

      public DatasetsUpdateParamsSangforFileParseConfig build() {
        return new DatasetsUpdateParamsSangforFileParseConfig(this);
      }
    }
  }
}
