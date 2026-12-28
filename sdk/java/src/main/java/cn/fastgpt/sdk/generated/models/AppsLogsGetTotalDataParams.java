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
 * AppsLogsGetTotalDataParams represents request parameters for {@code apps.logs.getTotalData} (GET /proApi/core/app/logs/getTotalData).
 */
public final class AppsLogsGetTotalDataParams {
  @JsonProperty("appId")
  private final JsonField<String> appId;

  private AppsLogsGetTotalDataParams(Builder builder) {
    this.appId = builder.appId;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.appId = this.appId;
    return b;
  }

  /**
   * 应用 ID，需具备日志查看权限，不支持应用 API Key
   */
  @JsonProperty("appId")
  public JsonField<String> appId() {
    return appId;
  }

  public static final class Builder {
    private JsonField<String> appId = JsonField.ofMissing();

    private Builder() {}

    /**
     * 应用 ID，需具备日志查看权限，不支持应用 API Key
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

    public AppsLogsGetTotalDataParams build() {
      return new AppsLogsGetTotalDataParams(this);
    }
  }
}
