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
 * DatasetsBatchDeleteParams represents request parameters for {@code datasets.batchDelete} (POST /core/dataset/batch/delete).
 */
public final class DatasetsBatchDeleteParams {
  @JsonProperty("ids")
  private final List<String> ids;

  private DatasetsBatchDeleteParams(Builder builder) {
    this.ids = Objects.requireNonNull(builder.ids, "ids must not be null");
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.ids = this.ids;
    return b;
  }

  /**
   * 需要批量操作的资源 ID 列表
   */
  @JsonProperty("ids")
  public List<String> ids() {
    return ids;
  }

  public static final class Builder {
    private List<String> ids;

    private Builder() {}

    /**
     * 需要批量操作的资源 ID 列表
     */
    public Builder ids(List<String> value) {
      this.ids = value == null ? null : List.copyOf(value);
      return this;
    }

    public DatasetsBatchDeleteParams build() {
      return new DatasetsBatchDeleteParams(this);
    }
  }
}
