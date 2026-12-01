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
 * ModelsSummaryParams represents request parameters for {@code models.summary} (POST /core/ai/model/summary).
 */
public final class ModelsSummaryParams {
  @JsonProperty("modelIds")
  private final List<String> modelIds;

  @JsonProperty("appId")
  private final JsonField<String> appId;

  private ModelsSummaryParams(Builder builder) {
    this.modelIds = Objects.requireNonNull(builder.modelIds, "modelIds must not be null");
    this.appId = builder.appId;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.modelIds = this.modelIds;
    b.appId = this.appId;
    return b;
  }

  /**
   * 待查询的稳定模型 ID，最多 100 个
   */
  @JsonProperty("modelIds")
  public List<String> modelIds() {
    return modelIds;
  }

  /**
   * 应用 ID；存在时会将应用基线资源中的模型视作有权限
   */
  @JsonProperty("appId")
  public JsonField<String> appId() {
    return appId;
  }

  public static final class Builder {
    private List<String> modelIds;
    private JsonField<String> appId = JsonField.ofMissing();

    private Builder() {}

    /**
     * 待查询的稳定模型 ID，最多 100 个
     */
    public Builder modelIds(List<String> value) {
      this.modelIds = value == null ? null : List.copyOf(value);
      return this;
    }

    /**
     * 应用 ID；存在时会将应用基线资源中的模型视作有权限
     */
    public Builder appId(String value) {
      this.appId = JsonField.ofNullable(value);
      return this;
    }

    public Builder appIdField(JsonField<String> field) {
      this.appId = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder appIdNull() {
      this.appId = JsonField.ofNull();
      return this;
    }

    public Builder omitAppId() {
      this.appId = JsonField.ofMissing();
      return this;
    }

    public ModelsSummaryParams build() {
      return new ModelsSummaryParams(this);
    }
  }
}
