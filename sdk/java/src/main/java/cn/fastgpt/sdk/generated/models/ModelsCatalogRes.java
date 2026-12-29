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
 * ModelsCatalogRes represents the response payload for {@code models.catalog} (GET /core/ai/model/catalog).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ModelsCatalogRes {
  @JsonProperty("version")
  private String version;

  @JsonProperty("data")
  private ModelsCatalogResData data;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ModelsCatalogRes() {}

  /**
   * 当前成员模型目录内容版本
   */
  @JsonProperty("version")
  public String version() {
    return version;
  }

  /**
   * 版本变化或成员显式请求创建人资料时返回完整目录；否则版本一致时省略
   */
  @JsonProperty("data")
  public ModelsCatalogResData data() {
    return data;
  }

  @JsonAnySetter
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
   * 创建人资料，仅成员展示请求返回
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemLlmSourceMember {
    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemLlmSourceMember() {}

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
  public static final class ModelsCatalogResDataModelsItemLlmPricingTiersItem {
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

    private ModelsCatalogResDataModelsItemLlmPricingTiersItem() {}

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
  public static final class ModelsCatalogResDataModelsItemLlmPricing {
    @JsonProperty("tiers")
    private List<ModelsCatalogResDataModelsItemLlmPricingTiersItem> tiers;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemLlmPricing() {}

    /**
     * LLM 阶梯价格，下限从上一档上限推导
     */
    @JsonProperty("tiers")
    public List<ModelsCatalogResDataModelsItemLlmPricingTiersItem> tiers() {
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
  public static final class ModelsCatalogResDataModelsItemLlmConfig {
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

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemLlmConfig() {}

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

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * ModelsCatalogResDataModelsItem Llm variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemLlm {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("sourceMember")
    private ModelsCatalogResDataModelsItemLlmSourceMember sourceMember;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("pricing")
    private ModelsCatalogResDataModelsItemLlmPricing pricing;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private ModelsCatalogResDataModelsItemLlmConfig config;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemLlm() {}

    /**
     * 模型稳定 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * Provider 请求使用的模型标识
     */
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 模型展示名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 模型提供商标识
     */
    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    /**
     * 模型实例作用域
     * Allowed values: "system", "team", "unknown".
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

    /**
     * 模型归属成员 ID
     */
    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    /**
     * 创建人资料，仅成员展示请求返回
     */
    @JsonProperty("sourceMember")
    public ModelsCatalogResDataModelsItemLlmSourceMember sourceMember() {
      return sourceMember;
    }

    /**
     * 模型图标
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 模型是否启用
     */
    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * LLM 每百万 Tokens 阶梯价格；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsCatalogResDataModelsItemLlmPricing pricing() {
      return pricing;
    }

    /**
     * Fixed value: "llm".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public ModelsCatalogResDataModelsItemLlmConfig config() {
      return config;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 创建人资料，仅成员展示请求返回
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemEmbeddingSourceMember {
    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemEmbeddingSourceMember() {}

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

  /**
   * 每固定计价单位的积分单价；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemEmbeddingPricing {
    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemEmbeddingPricing() {}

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
  public static final class ModelsCatalogResDataModelsItemEmbeddingConfig {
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

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemEmbeddingConfig() {}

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

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * ModelsCatalogResDataModelsItem Embedding variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemEmbedding {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("sourceMember")
    private ModelsCatalogResDataModelsItemEmbeddingSourceMember sourceMember;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("pricing")
    private ModelsCatalogResDataModelsItemEmbeddingPricing pricing;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private ModelsCatalogResDataModelsItemEmbeddingConfig config;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemEmbedding() {}

    /**
     * 模型稳定 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * Provider 请求使用的模型标识
     */
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 模型展示名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 模型提供商标识
     */
    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    /**
     * 模型实例作用域
     * Allowed values: "system", "team", "unknown".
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

    /**
     * 模型归属成员 ID
     */
    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    /**
     * 创建人资料，仅成员展示请求返回
     */
    @JsonProperty("sourceMember")
    public ModelsCatalogResDataModelsItemEmbeddingSourceMember sourceMember() {
      return sourceMember;
    }

    /**
     * 模型图标
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 模型是否启用
     */
    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * 每固定计价单位的积分单价；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsCatalogResDataModelsItemEmbeddingPricing pricing() {
      return pricing;
    }

    /**
     * Fixed value: "embedding".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public ModelsCatalogResDataModelsItemEmbeddingConfig config() {
      return config;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 创建人资料，仅成员展示请求返回
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemRerankSourceMember {
    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemRerankSourceMember() {}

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

  /**
   * 每固定计价单位的积分单价；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemRerankPricing {
    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemRerankPricing() {}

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
  public static final class ModelsCatalogResDataModelsItemRerankConfig {
    @JsonProperty("maxToken")
    private Double maxToken;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemRerankConfig() {}

    @JsonProperty("maxToken")
    public Double maxToken() {
      return maxToken;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * ModelsCatalogResDataModelsItem Rerank variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemRerank {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("sourceMember")
    private ModelsCatalogResDataModelsItemRerankSourceMember sourceMember;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("pricing")
    private ModelsCatalogResDataModelsItemRerankPricing pricing;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private ModelsCatalogResDataModelsItemRerankConfig config;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemRerank() {}

    /**
     * 模型稳定 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * Provider 请求使用的模型标识
     */
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 模型展示名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 模型提供商标识
     */
    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    /**
     * 模型实例作用域
     * Allowed values: "system", "team", "unknown".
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

    /**
     * 模型归属成员 ID
     */
    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    /**
     * 创建人资料，仅成员展示请求返回
     */
    @JsonProperty("sourceMember")
    public ModelsCatalogResDataModelsItemRerankSourceMember sourceMember() {
      return sourceMember;
    }

    /**
     * 模型图标
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 模型是否启用
     */
    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * 每固定计价单位的积分单价；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsCatalogResDataModelsItemRerankPricing pricing() {
      return pricing;
    }

    /**
     * Fixed value: "rerank".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public ModelsCatalogResDataModelsItemRerankConfig config() {
      return config;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 创建人资料，仅成员展示请求返回
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemTtsSourceMember {
    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemTtsSourceMember() {}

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

  /**
   * ModelsCatalogResDataModelsItemTtsPricing Characters variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemTtsPricingCharacters {
    @JsonProperty("type")
    private String type;

    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemTtsPricingCharacters() {}

    /**
     * Fixed value: "characters".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 每百万字符的积分单价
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

  /**
   * ModelsCatalogResDataModelsItemTtsPricing Tokens variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemTtsPricingTokens {
    @JsonProperty("type")
    private String type;

    @JsonProperty("inputPrice")
    private Double inputPrice;

    @JsonProperty("outputPrice")
    private Double outputPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemTtsPricingTokens() {}

    /**
     * Fixed value: "tokens".
     */
    @JsonProperty("type")
    public String type() {
      return type;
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

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * TTS 固定按每百万字符或每百万 Tokens 计价；缺省免费
   */
  public static final class ModelsCatalogResDataModelsItemTtsPricing {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ModelsCatalogResDataModelsItemTtsPricing(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ModelsCatalogResDataModelsItemTtsPricing fromJson(JsonNode rawJson) {
      return new ModelsCatalogResDataModelsItemTtsPricing(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isCharacters() {
      return rawJson != null && rawJson.isObject() && "characters".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsCatalogResDataModelsItemTtsPricingCharacters> asCharacters() {
      if (!isCharacters()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsCatalogResDataModelsItemTtsPricingCharacters.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isTokens() {
      return rawJson != null && rawJson.isObject() && "tokens".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsCatalogResDataModelsItemTtsPricingTokens> asTokens() {
      if (!isTokens()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsCatalogResDataModelsItemTtsPricingTokens.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemTtsConfigVoicesItem {
    @JsonProperty("label")
    private String label;

    @JsonProperty("value")
    private String value;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemTtsConfigVoicesItem() {}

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
  public static final class ModelsCatalogResDataModelsItemTtsConfig {
    @JsonProperty("voices")
    private List<ModelsCatalogResDataModelsItemTtsConfigVoicesItem> voices;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemTtsConfig() {}

    @JsonProperty("voices")
    public List<ModelsCatalogResDataModelsItemTtsConfigVoicesItem> voices() {
      return voices;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * ModelsCatalogResDataModelsItem Tts variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemTts {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("sourceMember")
    private ModelsCatalogResDataModelsItemTtsSourceMember sourceMember;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("pricing")
    private ModelsCatalogResDataModelsItemTtsPricing pricing;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private ModelsCatalogResDataModelsItemTtsConfig config;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemTts() {}

    /**
     * 模型稳定 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * Provider 请求使用的模型标识
     */
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 模型展示名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 模型提供商标识
     */
    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    /**
     * 模型实例作用域
     * Allowed values: "system", "team", "unknown".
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

    /**
     * 模型归属成员 ID
     */
    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    /**
     * 创建人资料，仅成员展示请求返回
     */
    @JsonProperty("sourceMember")
    public ModelsCatalogResDataModelsItemTtsSourceMember sourceMember() {
      return sourceMember;
    }

    /**
     * 模型图标
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 模型是否启用
     */
    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * TTS 固定按每百万字符或每百万 Tokens 计价；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsCatalogResDataModelsItemTtsPricing pricing() {
      return pricing;
    }

    /**
     * Fixed value: "tts".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public ModelsCatalogResDataModelsItemTtsConfig config() {
      return config;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 创建人资料，仅成员展示请求返回
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemSttSourceMember {
    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemSttSourceMember() {}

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

  /**
   * ModelsCatalogResDataModelsItemSttPricing Duration variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemSttPricingDuration {
    @JsonProperty("type")
    private String type;

    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemSttPricingDuration() {}

    /**
     * Fixed value: "duration".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 每 60 秒的积分单价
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

  /**
   * ModelsCatalogResDataModelsItemSttPricing Tokens variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemSttPricingTokens {
    @JsonProperty("type")
    private String type;

    @JsonProperty("inputPrice")
    private Double inputPrice;

    @JsonProperty("outputPrice")
    private Double outputPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemSttPricingTokens() {}

    /**
     * Fixed value: "tokens".
     */
    @JsonProperty("type")
    public String type() {
      return type;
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

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * STT 固定按每 60 秒或每百万 Tokens 计价；缺省免费
   */
  public static final class ModelsCatalogResDataModelsItemSttPricing {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ModelsCatalogResDataModelsItemSttPricing(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ModelsCatalogResDataModelsItemSttPricing fromJson(JsonNode rawJson) {
      return new ModelsCatalogResDataModelsItemSttPricing(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isDuration() {
      return rawJson != null && rawJson.isObject() && "duration".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsCatalogResDataModelsItemSttPricingDuration> asDuration() {
      if (!isDuration()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsCatalogResDataModelsItemSttPricingDuration.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isTokens() {
      return rawJson != null && rawJson.isObject() && "tokens".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsCatalogResDataModelsItemSttPricingTokens> asTokens() {
      if (!isTokens()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsCatalogResDataModelsItemSttPricingTokens.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * ModelsCatalogResDataModelsItem Stt variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataModelsItemStt {
    @JsonProperty("modelId")
    private String modelId;

    @JsonProperty("model")
    private String model;

    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("scope")
    private String scope;

    @JsonProperty("sortOrder")
    private Long sortOrder;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("sourceMember")
    private ModelsCatalogResDataModelsItemSttSourceMember sourceMember;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("isActive")
    private Boolean isActive;

    @JsonProperty("isUpcomingDeprecation")
    private Boolean isUpcomingDeprecation;

    @JsonProperty("plannedDeprecationAt")
    private String plannedDeprecationAt;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("pricing")
    private ModelsCatalogResDataModelsItemSttPricing pricing;

    @JsonProperty("type")
    private String type;

    @JsonProperty("config")
    private Map<String, Object> config;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataModelsItemStt() {}

    /**
     * 模型稳定 ID
     */
    @JsonProperty("modelId")
    public String modelId() {
      return modelId;
    }

    /**
     * Provider 请求使用的模型标识
     */
    @JsonProperty("model")
    public String model() {
      return model;
    }

    /**
     * 模型展示名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 模型提供商标识
     */
    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    /**
     * 模型实例作用域
     * Allowed values: "system", "team", "unknown".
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

    /**
     * 模型归属成员 ID
     */
    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    /**
     * 创建人资料，仅成员展示请求返回
     */
    @JsonProperty("sourceMember")
    public ModelsCatalogResDataModelsItemSttSourceMember sourceMember() {
      return sourceMember;
    }

    /**
     * 模型图标
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 模型是否启用
     */
    @JsonProperty("isActive")
    public Boolean isActive() {
      return isActive;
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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * STT 固定按每 60 秒或每百万 Tokens 计价；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsCatalogResDataModelsItemSttPricing pricing() {
      return pricing;
    }

    /**
     * Fixed value: "stt".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    @JsonProperty("config")
    public Map<String, Object> config() {
      return config;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  public static final class ModelsCatalogResDataModelsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ModelsCatalogResDataModelsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ModelsCatalogResDataModelsItem fromJson(JsonNode rawJson) {
      return new ModelsCatalogResDataModelsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isLlm() {
      return rawJson != null && rawJson.isObject() && "llm".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsCatalogResDataModelsItemLlm> asLlm() {
      if (!isLlm()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsCatalogResDataModelsItemLlm.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isEmbedding() {
      return rawJson != null && rawJson.isObject() && "embedding".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsCatalogResDataModelsItemEmbedding> asEmbedding() {
      if (!isEmbedding()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsCatalogResDataModelsItemEmbedding.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isRerank() {
      return rawJson != null && rawJson.isObject() && "rerank".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsCatalogResDataModelsItemRerank> asRerank() {
      if (!isRerank()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsCatalogResDataModelsItemRerank.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isTts() {
      return rawJson != null && rawJson.isObject() && "tts".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsCatalogResDataModelsItemTts> asTts() {
      if (!isTts()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsCatalogResDataModelsItemTts.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isStt() {
      return rawJson != null && rawJson.isObject() && "stt".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsCatalogResDataModelsItemStt> asStt() {
      if (!isStt()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsCatalogResDataModelsItemStt.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResDataProvidersItemValue {
    @JsonProperty("en")
    private String en;

    @JsonProperty("zh-CN")
    private String zhCn;

    @JsonProperty("zh-Hant")
    private String zhHant;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataProvidersItemValue() {}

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

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
  public static final class ModelsCatalogResDataProvidersItem {
    @JsonProperty("provider")
    private String provider;

    @JsonProperty("value")
    private ModelsCatalogResDataProvidersItemValue value;

    @JsonProperty("avatar")
    private String avatar;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataProvidersItem() {}

    /**
     * 模型提供商标识
     */
    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    @JsonProperty("value")
    public ModelsCatalogResDataProvidersItemValue value() {
      return value;
    }

    /**
     * 模型提供商图标
     */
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
  public static final class ModelsCatalogResDataDefaultModelIds {
    @JsonProperty("llm")
    private String llm;

    @JsonProperty("embedding")
    private String embedding;

    @JsonProperty("tts")
    private String tts;

    @JsonProperty("stt")
    private String stt;

    @JsonProperty("rerank")
    private String rerank;

    @JsonProperty("datasetTextLLM")
    private String datasetTextLlm;

    @JsonProperty("datasetImageLLM")
    private String datasetImageLlm;

    @JsonProperty("chatTitleLLM")
    private String chatTitleLlm;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResDataDefaultModelIds() {}

    @JsonProperty("llm")
    public String llm() {
      return llm;
    }

    @JsonProperty("embedding")
    public String embedding() {
      return embedding;
    }

    @JsonProperty("tts")
    public String tts() {
      return tts;
    }

    @JsonProperty("stt")
    public String stt() {
      return stt;
    }

    @JsonProperty("rerank")
    public String rerank() {
      return rerank;
    }

    @JsonProperty("datasetTextLLM")
    public String datasetTextLlm() {
      return datasetTextLlm;
    }

    @JsonProperty("datasetImageLLM")
    public String datasetImageLlm() {
      return datasetImageLlm;
    }

    @JsonProperty("chatTitleLLM")
    public String chatTitleLlm() {
      return chatTitleLlm;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * 版本变化或成员显式请求创建人资料时返回完整目录；否则版本一致时省略
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsCatalogResData {
    @JsonProperty("models")
    private List<ModelsCatalogResDataModelsItem> models;

    @JsonProperty("providers")
    private List<ModelsCatalogResDataProvidersItem> providers;

    @JsonProperty("defaultModelIds")
    private ModelsCatalogResDataDefaultModelIds defaultModelIds;

    @JsonProperty("autoRerankStatus")
    private String autoRerankStatus;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsCatalogResData() {}

    @JsonProperty("models")
    public List<ModelsCatalogResDataModelsItem> models() {
      return models;
    }

    @JsonProperty("providers")
    public List<ModelsCatalogResDataProvidersItem> providers() {
      return providers;
    }

    @JsonProperty("defaultModelIds")
    public ModelsCatalogResDataDefaultModelIds defaultModelIds() {
      return defaultModelIds;
    }

    /**
     * 当前身份在无应用发布快照时对系统全局默认重排模型的可用状态（available=可用，unconfigured=系统未配置默认重排模型，unauthorized=已配置但无使用权限；与服务端自动重排口径一致，不回退到次选重排模型）
     * Allowed values: "available", "unconfigured", "unauthorized".
     */
    @JsonProperty("autoRerankStatus")
    public String autoRerankStatus() {
      return autoRerankStatus;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
