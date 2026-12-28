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
 * DatasetsCollectionsListRes represents the response payload for {@code datasets.collections.list} (POST /core/dataset/collection/listV2).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsCollectionsListRes {
  @JsonProperty("total")
  private Double total;

  @JsonProperty("list")
  private List<DatasetsCollectionsListResListItem> list;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsCollectionsListRes() {}

  @JsonProperty("total")
  public Double total() {
    return total;
  }

  @JsonProperty("list")
  public List<DatasetsCollectionsListResListItem> list() {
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

  public static final class DatasetsCollectionsListResListItemTagsItemVariant2Value {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public DatasetsCollectionsListResListItemTagsItemVariant2Value(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static DatasetsCollectionsListResListItemTagsItemVariant2Value fromJson(JsonNode rawJson) {
      return new DatasetsCollectionsListResListItemTagsItemVariant2Value(rawJson);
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

    public boolean isNumber() {
      return rawJson != null && rawJson.isNumber();
    }

    public Optional<Double> asNumber() {
      return isNumber() ? Optional.of(rawJson.asDouble()) : Optional.empty();
    }

    public boolean isList() {
      return rawJson != null && rawJson.isArray();
    }

    public Optional<List<String>> asList() {
      if (!isList()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<List<String>>() {}.getType()));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public List<String> list() {
      return asList().orElse(null);
    }
  }

  /**
   * DatasetsCollectionsListResListItemTagsItem Variant2 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsListResListItemTagsItemVariant2 {
    @JsonProperty("tag")
    private String tag;

    @JsonProperty("value")
    private DatasetsCollectionsListResListItemTagsItemVariant2Value value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsListResListItemTagsItemVariant2() {}

    @JsonProperty("tag")
    public String tag() {
      return tag;
    }

    @JsonProperty("value")
    public DatasetsCollectionsListResListItemTagsItemVariant2Value value() {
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

  public static final class DatasetsCollectionsListResListItemTagsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public DatasetsCollectionsListResListItemTagsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static DatasetsCollectionsListResListItemTagsItem fromJson(JsonNode rawJson) {
      return new DatasetsCollectionsListResListItemTagsItem(rawJson);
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

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject();
    }

    public Optional<DatasetsCollectionsListResListItemTagsItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, DatasetsCollectionsListResListItemTagsItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * 权限对象序列化后的 JSON 结构
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsListResListItemPermission {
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

    private DatasetsCollectionsListResListItemPermission() {}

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

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class DatasetsCollectionsListResListItem {
    @JsonProperty("_id")
    private String id_;

    @JsonProperty("parentId")
    private String parentId;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("name")
    private String name;

    @JsonProperty("type")
    private String type;

    @JsonProperty("createTime")
    private String createTime;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("forbid")
    private Boolean forbid;

    @JsonProperty("trainingType")
    private String trainingType;

    @JsonProperty("tags")
    private List<DatasetsCollectionsListResListItemTagsItem> tags;

    @JsonProperty("externalFileId")
    private String externalFileId;

    @JsonProperty("apiFileId")
    private String apiFileId;

    @JsonProperty("syncChildren")
    private Boolean syncChildren;

    @JsonProperty("fileId")
    private String fileId;

    @JsonProperty("rawLink")
    private String rawLink;

    @JsonProperty("permission")
    private DatasetsCollectionsListResListItemPermission permission;

    @JsonProperty("dataAmount")
    private Double dataAmount;

    @JsonProperty("folderAccessMode")
    private String folderAccessMode;

    @JsonProperty("trainingAmount")
    private Double trainingAmount;

    @JsonProperty("activeTrainingAmount")
    private Double activeTrainingAmount;

    @JsonProperty("finalErrorAmount")
    private Double finalErrorAmount;

    @JsonProperty("hasError")
    private Boolean hasError;

    @JsonProperty("slowestTrainingMode")
    private String slowestTrainingMode;

    @JsonProperty("slowestTrainingStatus")
    private String slowestTrainingStatus;

    @JsonProperty("pausedStatus")
    private String pausedStatus;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private DatasetsCollectionsListResListItem() {}

    /**
     * 集合 ID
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
     * 团队成员 ID
     */
    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    /**
     * 名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 集合类型
     * Allowed values: "folder", "virtual", "file", "link", "externalFile", "apiFile", "images", "audio", "video", "unknown".
     */
    @JsonProperty("type")
    public String type() {
      return type;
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
     * 是否禁用
     */
    @JsonProperty("forbid")
    public Boolean forbid() {
      return forbid;
    }

    /**
     * 训练类型
     * Allowed values: "chunk", "qa", "imageParse", "backup", "template", "auto".
     */
    @JsonProperty("trainingType")
    public String trainingType() {
      return trainingType;
    }

    /**
     * 标签。string 为标签名；新格式为 { tag, value }
     */
    @JsonProperty("tags")
    public List<DatasetsCollectionsListResListItemTagsItem> tags() {
      return tags;
    }

    /**
     * 外部文件 ID
     */
    @JsonProperty("externalFileId")
    public String externalFileId() {
      return externalFileId;
    }

    /**
     * API 文件 ID
     */
    @JsonProperty("apiFileId")
    public String apiFileId() {
      return apiFileId;
    }

    /**
     * API 集合是否自动同步新增直属子级；缺省兼容存量视为 true
     */
    @JsonProperty("syncChildren")
    public Boolean syncChildren() {
      return syncChildren;
    }

    /**
     * 文件 ID
     */
    @JsonProperty("fileId")
    public String fileId() {
      return fileId;
    }

    /**
     * 原始链接
     */
    @JsonProperty("rawLink")
    public String rawLink() {
      return rawLink;
    }

    /**
     * 权限对象序列化后的 JSON 结构
     */
    @JsonProperty("permission")
    public DatasetsCollectionsListResListItemPermission permission() {
      return permission;
    }

    /**
     * 数据数量
     */
    @JsonProperty("dataAmount")
    public Double dataAmount() {
      return dataAmount;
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
     * 剩余训练数量
     */
    @JsonProperty("trainingAmount")
    public Double trainingAmount() {
      return trainingAmount;
    }

    /**
     * 仍会继续处理的训练数量
     */
    @JsonProperty("activeTrainingAmount")
    public Double activeTrainingAmount() {
      return activeTrainingAmount;
    }

    /**
     * 最终/阻塞异常训练数量
     */
    @JsonProperty("finalErrorAmount")
    public Double finalErrorAmount() {
      return finalErrorAmount;
    }

    /**
     * 是否存在最终/阻塞异常
     */
    @JsonProperty("hasError")
    public Boolean hasError() {
      return hasError;
    }

    /**
     * 最慢训练阶段
     * Allowed values: "chunk", "parse", "rebuildIndex", "rebuildSynonym", "index", "qa", "auto", "image", "imageParse", "unknown".
     */
    @JsonProperty("slowestTrainingMode")
    public String slowestTrainingMode() {
      return slowestTrainingMode;
    }

    /**
     * 最慢训练阶段状态
     * Allowed values: "running", "error", "ready", "unknown".
     */
    @JsonProperty("slowestTrainingStatus")
    public String slowestTrainingStatus() {
      return slowestTrainingStatus;
    }

    /**
     * 集合因团队额度不足暂停的原因（积分不足或知识库容量不足）
     * Allowed values: "paused_unpaid", "paused_capacity".
     */
    @JsonProperty("pausedStatus")
    public String pausedStatus() {
      return pausedStatus;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
