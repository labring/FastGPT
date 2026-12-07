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
 * ModelsListRes represents the response payload for {@code models.list} (GET /core/ai/model/list).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class ModelsListRes {
  @JsonProperty("models")
  private List<ModelsListResModelsItem> models;

  @JsonProperty("providers")
  private List<ModelsListResProvidersItem> providers;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ModelsListRes() {}

  @JsonProperty("models")
  public List<ModelsListResModelsItem> models() {
    return models;
  }

  @JsonProperty("providers")
  public List<ModelsListResProvidersItem> providers() {
    return providers;
  }

  @JsonAnySetter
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
  public static final class ModelsListResModelsItemLlmPricingTiersItem {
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

    private ModelsListResModelsItemLlmPricingTiersItem() {}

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
  public static final class ModelsListResModelsItemLlmPricing {
    @JsonProperty("tiers")
    private List<ModelsListResModelsItemLlmPricingTiersItem> tiers;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemLlmPricing() {}

    /**
     * LLM 阶梯价格，下限从上一档上限推导
     */
    @JsonProperty("tiers")
    public List<ModelsListResModelsItemLlmPricingTiersItem> tiers() {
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
  public static final class ModelsListResModelsItemLlmConfig {
    @JsonProperty("maxContext")
    private Double maxContext;

    @JsonProperty("vision")
    private Boolean vision;

    @JsonProperty("audio")
    private Boolean audio;

    @JsonProperty("video")
    private Boolean video;

    @JsonProperty("reasoning")
    private Boolean reasoning;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemLlmConfig() {}

    @JsonProperty("maxContext")
    public Double maxContext() {
      return maxContext;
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

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * ModelsListResModelsItem Llm variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemLlm {
    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("pricing")
    private ModelsListResModelsItemLlmPricing pricing;

    @JsonProperty("config")
    private ModelsListResModelsItemLlmConfig config;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemLlm() {}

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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * 模型类型
     * Fixed value: "llm".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * LLM 每百万 Tokens 阶梯价格；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsListResModelsItemLlmPricing pricing() {
      return pricing;
    }

    @JsonProperty("config")
    public ModelsListResModelsItemLlmConfig config() {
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
   * 每固定计价单位的积分单价；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemEmbeddingPricing {
    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemEmbeddingPricing() {}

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
  public static final class ModelsListResModelsItemEmbeddingConfig {
    @JsonProperty("maxToken")
    private Double maxToken;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemEmbeddingConfig() {}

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
   * ModelsListResModelsItem Embedding variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemEmbedding {
    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("pricing")
    private ModelsListResModelsItemEmbeddingPricing pricing;

    @JsonProperty("config")
    private ModelsListResModelsItemEmbeddingConfig config;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemEmbedding() {}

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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * 模型类型
     * Fixed value: "embedding".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 每固定计价单位的积分单价；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsListResModelsItemEmbeddingPricing pricing() {
      return pricing;
    }

    @JsonProperty("config")
    public ModelsListResModelsItemEmbeddingConfig config() {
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
   * 每固定计价单位的积分单价；缺省免费
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemRerankPricing {
    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemRerankPricing() {}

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
  public static final class ModelsListResModelsItemRerankConfig {
    @JsonProperty("maxToken")
    private Double maxToken;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemRerankConfig() {}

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
   * ModelsListResModelsItem Rerank variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemRerank {
    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("pricing")
    private ModelsListResModelsItemRerankPricing pricing;

    @JsonProperty("config")
    private ModelsListResModelsItemRerankConfig config;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemRerank() {}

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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * 模型类型
     * Fixed value: "rerank".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 每固定计价单位的积分单价；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsListResModelsItemRerankPricing pricing() {
      return pricing;
    }

    @JsonProperty("config")
    public ModelsListResModelsItemRerankConfig config() {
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
   * ModelsListResModelsItemTtsPricing Characters variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemTtsPricingCharacters {
    @JsonProperty("type")
    private String type;

    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemTtsPricingCharacters() {}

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
   * ModelsListResModelsItemTtsPricing Tokens variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemTtsPricingTokens {
    @JsonProperty("type")
    private String type;

    @JsonProperty("inputPrice")
    private Double inputPrice;

    @JsonProperty("outputPrice")
    private Double outputPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemTtsPricingTokens() {}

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
  public static final class ModelsListResModelsItemTtsPricing {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ModelsListResModelsItemTtsPricing(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ModelsListResModelsItemTtsPricing fromJson(JsonNode rawJson) {
      return new ModelsListResModelsItemTtsPricing(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isCharacters() {
      return rawJson != null && rawJson.isObject() && "characters".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsListResModelsItemTtsPricingCharacters> asCharacters() {
      if (!isCharacters()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsListResModelsItemTtsPricingCharacters.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isTokens() {
      return rawJson != null && rawJson.isObject() && "tokens".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsListResModelsItemTtsPricingTokens> asTokens() {
      if (!isTokens()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsListResModelsItemTtsPricingTokens.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * ModelsListResModelsItem Tts variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemTts {
    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("pricing")
    private ModelsListResModelsItemTtsPricing pricing;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemTts() {}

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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * 模型类型
     * Fixed value: "tts".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * TTS 固定按每百万字符或每百万 Tokens 计价；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsListResModelsItemTtsPricing pricing() {
      return pricing;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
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
   * ModelsListResModelsItemSttPricing Duration variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemSttPricingDuration {
    @JsonProperty("type")
    private String type;

    @JsonProperty("unitPrice")
    private Double unitPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemSttPricingDuration() {}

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
   * ModelsListResModelsItemSttPricing Tokens variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemSttPricingTokens {
    @JsonProperty("type")
    private String type;

    @JsonProperty("inputPrice")
    private Double inputPrice;

    @JsonProperty("outputPrice")
    private Double outputPrice;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemSttPricingTokens() {}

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
  public static final class ModelsListResModelsItemSttPricing {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ModelsListResModelsItemSttPricing(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ModelsListResModelsItemSttPricing fromJson(JsonNode rawJson) {
      return new ModelsListResModelsItemSttPricing(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isDuration() {
      return rawJson != null && rawJson.isObject() && "duration".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsListResModelsItemSttPricingDuration> asDuration() {
      if (!isDuration()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsListResModelsItemSttPricingDuration.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isTokens() {
      return rawJson != null && rawJson.isObject() && "tokens".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsListResModelsItemSttPricingTokens> asTokens() {
      if (!isTokens()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsListResModelsItemSttPricingTokens.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  /**
   * ModelsListResModelsItem Stt variant.
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResModelsItemStt {
    @JsonProperty("name")
    private String name;

    @JsonProperty("provider")
    private String provider;

    @JsonProperty("testMode")
    private Boolean testMode;

    @JsonProperty("type")
    private String type;

    @JsonProperty("pricing")
    private ModelsListResModelsItemSttPricing pricing;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResModelsItemStt() {}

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
     * 是否为测试模式
     */
    @JsonProperty("testMode")
    public Boolean testMode() {
      return testMode;
    }

    /**
     * 模型类型
     * Fixed value: "stt".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * STT 固定按每 60 秒或每百万 Tokens 计价；缺省免费
     */
    @JsonProperty("pricing")
    public ModelsListResModelsItemSttPricing pricing() {
      return pricing;
    }

    @JsonAnySetter
    void putAdditionalProperty(String key, Object value) {
      if (key != null) {
        this.additionalProperties.put(key, value);
      }
    }

    @JsonAnyGetter
    public Map<String, Object> additionalProperties() {
      return Collections.unmodifiableMap(additionalProperties);
    }
  }

  public static final class ModelsListResModelsItem {
    private final JsonNode rawJson;

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public ModelsListResModelsItem(JsonNode rawJson) {
      this.rawJson = rawJson;
    }

    public static ModelsListResModelsItem fromJson(JsonNode rawJson) {
      return new ModelsListResModelsItem(rawJson);
    }

    @JsonValue
    public JsonNode rawJson() {
      return rawJson;
    }

    public boolean isLlm() {
      return rawJson != null && rawJson.isObject() && "llm".equals(rawJson.path("type").asText("")) && rawJson.has("config");
    }

    public Optional<ModelsListResModelsItemLlm> asLlm() {
      if (!isLlm()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsListResModelsItemLlm.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isEmbedding() {
      return rawJson != null && rawJson.isObject() && "embedding".equals(rawJson.path("type").asText("")) && rawJson.has("config");
    }

    public Optional<ModelsListResModelsItemEmbedding> asEmbedding() {
      if (!isEmbedding()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsListResModelsItemEmbedding.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isRerank() {
      return rawJson != null && rawJson.isObject() && "rerank".equals(rawJson.path("type").asText("")) && rawJson.has("config");
    }

    public Optional<ModelsListResModelsItemRerank> asRerank() {
      if (!isRerank()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsListResModelsItemRerank.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isTts() {
      return rawJson != null && rawJson.isObject() && "tts".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsListResModelsItemTts> asTts() {
      if (!isTts()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsListResModelsItemTts.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }

    public boolean isStt() {
      return rawJson != null && rawJson.isObject() && "stt".equals(rawJson.path("type").asText(""));
    }

    public Optional<ModelsListResModelsItemStt> asStt() {
      if (!isStt()) {
        return Optional.empty();
      }
      try {
        return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ModelsListResModelsItemStt.class));
      } catch (Exception ignored) {
        return Optional.empty();
      }
    }
  }

  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class ModelsListResProvidersItemValue {
    @JsonProperty("en")
    private String en;

    @JsonProperty("zh-CN")
    private String zhCn;

    @JsonProperty("zh-Hant")
    private String zhHant;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResProvidersItemValue() {}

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
  public static final class ModelsListResProvidersItem {
    @JsonProperty("provider")
    private String provider;

    @JsonProperty("value")
    private ModelsListResProvidersItemValue value;

    @JsonProperty("avatar")
    private String avatar;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private ModelsListResProvidersItem() {}

    /**
     * 模型提供商标识
     */
    @JsonProperty("provider")
    public String provider() {
      return provider;
    }

    @JsonProperty("value")
    public ModelsListResProvidersItemValue value() {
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
}
