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
 * ModelsCatalogParams represents request parameters for {@code models.catalog} (GET /core/ai/model/catalog).
 */
public final class ModelsCatalogParams {
  @JsonProperty("version")
  private final JsonField<String> version;

  @JsonProperty("includeSourceMember")
  private final JsonField<Boolean> includeSourceMember;

  @JsonProperty("orderBy")
  private final JsonField<String> orderBy;

  private ModelsCatalogParams(Builder builder) {
    this.version = builder.version;
    this.includeSourceMember = builder.includeSourceMember;
    this.orderBy = builder.orderBy;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.version = this.version;
    b.includeSourceMember = this.includeSourceMember;
    b.orderBy = this.orderBy;
    return b;
  }

  /**
   * 客户端已有目录版本
   */
  @JsonProperty("version")
  public JsonField<String> version() {
    return version;
  }

  /**
   * 补充创建人资料；仅成员生效，开启后始终返回完整目录，不使用版本缓存
   */
  @JsonProperty("includeSourceMember")
  public JsonField<Boolean> includeSourceMember() {
    return includeSourceMember;
  }

  /**
   * 可用模型页展示排序：自己的团队模型、共享给我的团队模型、系统模型依次展示，各组按自定义 rank 排列；省略时保留运行时顺序
   * Fixed value: "custom".
   */
  @JsonProperty("orderBy")
  public JsonField<String> orderBy() {
    return orderBy;
  }

  public static final class Builder {
    private JsonField<String> version = JsonField.ofMissing();
    private JsonField<Boolean> includeSourceMember = JsonField.ofMissing();
    private JsonField<String> orderBy = JsonField.ofMissing();

    private Builder() {}

    /**
     * 客户端已有目录版本
     */
    public Builder version(String value) {
      this.version = JsonField.ofNullable(value);
      return this;
    }

    public Builder versionField(JsonField<String> field) {
      this.version = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder versionNull() {
      this.version = JsonField.ofNull();
      return this;
    }

    public Builder omitVersion() {
      this.version = JsonField.ofMissing();
      return this;
    }

    /**
     * 补充创建人资料；仅成员生效，开启后始终返回完整目录，不使用版本缓存
     */
    public Builder includeSourceMember(Boolean value) {
      this.includeSourceMember = JsonField.ofNullable(value);
      return this;
    }

    public Builder includeSourceMemberField(JsonField<Boolean> field) {
      this.includeSourceMember = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder includeSourceMemberNull() {
      this.includeSourceMember = JsonField.ofNull();
      return this;
    }

    public Builder omitIncludeSourceMember() {
      this.includeSourceMember = JsonField.ofMissing();
      return this;
    }

    /**
     * 可用模型页展示排序：自己的团队模型、共享给我的团队模型、系统模型依次展示，各组按自定义 rank 排列；省略时保留运行时顺序
     * Fixed value: "custom".
     */
    public Builder orderBy(String value) {
      this.orderBy = JsonField.ofNullable(value);
      return this;
    }

    public Builder orderByField(JsonField<String> field) {
      this.orderBy = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder orderByNull() {
      this.orderBy = JsonField.ofNull();
      return this;
    }

    public Builder omitOrderBy() {
      this.orderBy = JsonField.ofMissing();
      return this;
    }

    public ModelsCatalogParams build() {
      return new ModelsCatalogParams(this);
    }
  }
}
