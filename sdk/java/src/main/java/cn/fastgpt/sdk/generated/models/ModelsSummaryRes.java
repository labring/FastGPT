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
 * ModelsSummaryRes represents the response payload for {@code models.summary} (POST /core/ai/model/summary).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ModelsSummaryRes {
  @JsonProperty("models")
  private List<ModelsSummaryResModelsItem> models;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ModelsSummaryRes() {}

  /**
   * 按请求顺序返回的模型展示详情
   */
  @JsonProperty("models")
  public List<ModelsSummaryResModelsItem> models() {
    return models;
  }

  @JsonAnySetter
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
   * ModelsSummaryResModelsItem Deleted variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsSummaryResModelsItemDeleted {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsSummaryResModelsItemDeleted() {}

    /**
     * 模型稳定 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 模型是否即将下架
     */
    @JsonProperty("isUpcomingDeprecation")
    public Boolean isUpcomingDeprecation() {
      return isUpcomingDeprecation;
    }

    /**
     * 系统模型计划下架时间，按东八区所选日期零点保存。更新省略时保留，null 清空
     */
    @JsonProperty("plannedDeprecationAt")
    public String plannedDeprecationAt() {
      return plannedDeprecationAt;
    }

    /**
     * 模型不存在
     * Fixed value: "deleted".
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
   * ModelsSummaryResModelsItem Variant2 variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsSummaryResModelsItemVariant2 {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("type")
    private String type;

    @JsonProperty("vision")
    private Boolean vision;

    @JsonProperty("audio")
    private Boolean audio;

    @JsonProperty("video")
    private Boolean video;

    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsSummaryResModelsItemVariant2() {}

    /**
     * 模型稳定 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * 模型是否即将下架
     */
    @JsonProperty("isUpcomingDeprecation")
    public Boolean isUpcomingDeprecation() {
      return isUpcomingDeprecation;
    }

    /**
     * 系统模型计划下架时间，按东八区所选日期零点保存。更新省略时保留，null 清空
     */
    @JsonProperty("plannedDeprecationAt")
    public String plannedDeprecationAt() {
      return plannedDeprecationAt;
    }

    /**
     * 模型类型，用于应用资源校验；旧版响应可能不包含此字段
     * Allowed values: "llm", "embedding", "tts", "stt", "rerank".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 语言模型是否开启视觉能力；非语言模型或旧版响应不包含此字段
     */
    @JsonProperty("vision")
    public Boolean vision() {
      return vision;
    }

    /**
     * 语言模型是否开启音频识别能力；非语言模型或旧版响应不包含此字段
     */
    @JsonProperty("audio")
    public Boolean audio() {
      return audio;
    }

    /**
     * 语言模型是否开启视频识别能力；非语言模型或旧版响应不包含此字段
     */
    @JsonProperty("video")
    public Boolean video() {
      return video;
    }

    /**
     * 模型展示名称；无权限时也用于提示
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 模型 logo 地址
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 当前身份的可用状态；无权限优先于停用
     * Allowed values: "active", "disabled", "forbidden".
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

  public static final class ModelsSummaryResModelsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ModelsSummaryResModelsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ModelsSummaryResModelsItem fromJson(JsonNode rawJson) {
      return new ModelsSummaryResModelsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isDeleted() {
      return rawJson != null && rawJson.isObject() && "deleted".equals(rawJson.path("status").asText(""));
    }

    public Optional<ModelsSummaryResModelsItemDeleted> asDeleted() {
      if (!isDeleted()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsSummaryResModelsItemDeleted.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isVariant2() {
      return rawJson != null && rawJson.isObject() && !("deleted".equals(rawJson.path("status").asText(""))) && rawJson.has("name");
    }

    public Optional<ModelsSummaryResModelsItemVariant2> asVariant2() {
      if (!isVariant2()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsSummaryResModelsItemVariant2.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }
}
