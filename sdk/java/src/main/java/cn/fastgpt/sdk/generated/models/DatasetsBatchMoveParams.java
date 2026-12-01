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
 * DatasetsBatchMoveParams represents request parameters for {@code datasets.batchMove} (POST /core/dataset/batch/move).
 */
public final class DatasetsBatchMoveParams {
  @JsonProperty("ids")
  private final List<String> ids;

  @JsonProperty("parentId")
  private final JsonField<String> parentId;

  private DatasetsBatchMoveParams(Builder builder) {
    this.ids = Objects.requireNonNull(builder.ids, "ids must not be null");
    this.parentId = builder.parentId;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.ids = this.ids;
    b.parentId = this.parentId;
    return b;
  }

  /**
   * 需要批量操作的资源 ID 列表
   */
  @JsonProperty("ids")
  public List<String> ids() {
    return ids;
  }

  /**
   * 目标父级目录 ID；传 null 表示移动到根目录
   */
  @JsonProperty("parentId")
  public JsonField<String> parentId() {
    return parentId;
  }

  public static final class Builder {
    private List<String> ids;
    private JsonField<String> parentId = JsonField.ofMissing();

    private Builder() {}

    /**
     * 需要批量操作的资源 ID 列表
     */
    public Builder ids(List<String> value) {
      this.ids = value == null ? null : List.copyOf(value);
      return this;
    }

    /**
     * 目标父级目录 ID；传 null 表示移动到根目录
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

    public DatasetsBatchMoveParams build() {
      return new DatasetsBatchMoveParams(this);
    }
  }
}
