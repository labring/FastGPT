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
 * DatasetsListRes represents the response payload for {@code datasets.list} (POST /core/dataset/listV2).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsListRes {
  @JsonProperty("total")
  private Double total;

  @JsonProperty("list")
  private List<DatasetsListResListItem> list;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsListRes() {}

  @JsonProperty("total")
  public Double total() {
    return total;
  }

  @JsonProperty("list")
  public List<DatasetsListResListItem> list() {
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

  /**
   * 权限对象序列化后的 JSON 结构
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsListResListItemPermission {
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

    private DatasetsListResListItemPermission() {}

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

  /**
   * 每固定计价单位的积分单价；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsListResListItemVectorModelPricing {
    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsListResListItemVectorModelPricing() {}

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
  public static final class DatasetsListResListItemVectorModelConfig {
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

    private DatasetsListResListItemVectorModelConfig() {}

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
   * 向量模型；目录或模型已删除时为空，已停用模型仍返回展示数据
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsListResListItemVectorModel {
    @JsonProperty("pricing")
    private DatasetsListResListItemVectorModelPricing pricing;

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
    private DatasetsListResListItemVectorModelConfig config;

    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("avatar")
    private String avatar;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsListResListItemVectorModel() {}

    /**
     * 每固定计价单位的积分单价；缺省免费
     */
    @JsonProperty("pricing")
    public DatasetsListResListItemVectorModelPricing pricing() {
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
    public DatasetsListResListItemVectorModelConfig config() {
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
   * 来源成员
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsListResListItemSourceMember {
    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsListResListItemSourceMember() {}

    /**
     * 成员名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 成员头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 成员状态
     * Allowed values: "active", "pendingLeave", "leave", "forbidden", "waiting", "unknown".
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
  public static final class DatasetsListResListItem {
    @JsonProperty("_id")
    private String id_;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("createTime")
    private String createTime;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("name")
    private String name;

    @JsonProperty("intro")
    private String intro;

    @JsonProperty("type")
    private String type;

    @JsonProperty("permission")
    private DatasetsListResListItemPermission permission;

    @JsonProperty("appCount")
    private Long appCount;

    @JsonProperty("fileCount")
    private Long fileCount;

    @JsonProperty("vectorModel")
    private DatasetsListResListItemVectorModel vectorModel;

    @JsonProperty("inheritPermission")
    private Boolean inheritPermission;

    @JsonProperty("private")
    private Boolean private_;

    @JsonProperty("folderAccessMode")
    private String folderAccessMode;

    @JsonProperty("externalDatasetPluginName")
    private String externalDatasetPluginName;

    @JsonProperty("externalDatasetPluginAvatar")
    private String externalDatasetPluginAvatar;

    @JsonProperty("sourceMember")
    private DatasetsListResListItemSourceMember sourceMember;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsListResListItem() {}

    /**
     * 数据集 ID
     */
    @JsonProperty("_id")
    public String id_() {
      return id_;
    }

    /**
     * 团队成员 ID
     */
    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    /**
     * 头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 创建时间
     */
    @JsonProperty("createTime")
    public String createTime() {
      return createTime;
    }

    /**
     * 更新时间
     */
    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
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
     * 权限对象序列化后的 JSON 结构
     */
    @JsonProperty("permission")
    public DatasetsListResListItemPermission permission() {
      return permission;
    }

    /**
     * 被正式应用引用的数量，开启引用统计时仅非文件夹资源的 Owner 返回
     */
    @JsonProperty("appCount")
    public Long appCount() {
      return appCount;
    }

    /**
     * 知识库所有层级的非目录集合数量，不按文件权限过滤；仅 listV2 请求 withFileCount 时返回，folder 类型不返回
     */
    @JsonProperty("fileCount")
    public Long fileCount() {
      return fileCount;
    }

    /**
     * 向量模型；目录或模型已删除时为空，已停用模型仍返回展示数据
     */
    @JsonProperty("vectorModel")
    public DatasetsListResListItemVectorModel vectorModel() {
      return vectorModel;
    }

    /**
     * 继承权限
     */
    @JsonProperty("inheritPermission")
    public Boolean inheritPermission() {
      return inheritPermission;
    }

    /**
     * 是否私有
     */
    @JsonProperty("private")
    public Boolean private_() {
      return private_;
    }

    /**
     * 文件夹访问方式；navigate 仅允许浏览可读后代，不授予真实读取权限
     * Allowed values: "read", "navigate".
     */
    @JsonProperty("folderAccessMode")
    public String folderAccessMode() {
      return folderAccessMode;
    }

    /**
     * 外部知识库关联插件展示名称（如 Dify 知识库）
     */
    @JsonProperty("externalDatasetPluginName")
    public String externalDatasetPluginName() {
      return externalDatasetPluginName;
    }

    /**
     * 外部知识库关联插件图标
     */
    @JsonProperty("externalDatasetPluginAvatar")
    public String externalDatasetPluginAvatar() {
      return externalDatasetPluginAvatar;
    }

    /**
     * 来源成员
     */
    @JsonProperty("sourceMember")
    public DatasetsListResListItemSourceMember sourceMember() {
      return sourceMember;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
