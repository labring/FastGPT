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
 * DatasetsCollectionsDetailParams represents request parameters for {@code datasets.collections.detail} (GET /core/dataset/collection/detail).
 */
public final class DatasetsCollectionsDetailParams {
  @JsonProperty("id")
  private final String id;

  private DatasetsCollectionsDetailParams(Builder builder) {
    this.id = Objects.requireNonNull(builder.id, "id must not be null");
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.id = this.id;
    return b;
  }

  /**
   * 集合 ID
   */
  @JsonProperty("id")
  public String id() {
    return id;
  }

  public static final class Builder {
    private String id;

    private Builder() {}

    /**
     * 集合 ID
     */
    public Builder id(String value) {
      this.id = value;
      return this;
    }

    public DatasetsCollectionsDetailParams build() {
      return new DatasetsCollectionsDetailParams(this);
    }
  }
}
