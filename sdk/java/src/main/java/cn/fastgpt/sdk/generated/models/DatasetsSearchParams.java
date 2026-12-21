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
 * DatasetsSearchParams represents request parameters for {@code datasets.search} (POST /core/dataset/search).
 */
public final class DatasetsSearchParams {
  @JsonProperty("scope")
  private final DatasetsSearchParamsScope scope;

  @JsonProperty("query")
  private final DatasetsSearchParamsQuery query;

  @JsonProperty("retrieval")
  private final JsonField<DatasetsSearchParamsRetrieval> retrieval;

  @JsonProperty("rerank")
  private final JsonField<DatasetsSearchParamsRerank> rerank;

  @JsonProperty("queryExtension")
  private final JsonField<DatasetsSearchParamsQueryExtension> queryExtension;

  @JsonProperty("result")
  private final JsonField<DatasetsSearchParamsResult> result;

  @JsonProperty("usageScene")
  private final JsonField<String> usageScene;

  private DatasetsSearchParams(Builder builder) {
    this.scope = Objects.requireNonNull(builder.scope, "scope must not be null");
    this.query = Objects.requireNonNull(builder.query, "query must not be null");
    this.retrieval = builder.retrieval;
    this.rerank = builder.rerank;
    this.queryExtension = builder.queryExtension;
    this.result = builder.result;
    this.usageScene = builder.usageScene;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.scope = this.scope;
    b.query = this.query;
    b.retrieval = this.retrieval;
    b.rerank = this.rerank;
    b.queryExtension = this.queryExtension;
    b.result = this.result;
    b.usageScene = this.usageScene;
    return b;
  }

  /**
   * 搜索范围
   */
  @JsonProperty("scope")
  public DatasetsSearchParamsScope scope() {
    return scope;
  }

  /**
   * 搜索内容
   */
  @JsonProperty("query")
  public DatasetsSearchParamsQuery query() {
    return query;
  }

  /**
   * 召回配置
   */
  @JsonProperty("retrieval")
  public JsonField<DatasetsSearchParamsRetrieval> retrieval() {
    return retrieval;
  }

  /**
   * 重排配置。省略时单模型默认不重排，跨多索引模型联合检索（非全文检索且含文本查询）将自动使用系统默认重排模型融合（未配置默认重排模型或无使用权限时直接报错）；显式传入 enabled=false 仅支持单索引模型或纯全文检索，跨不同索引模型非全文检索将拒绝执行；关闭时不能传模型或权重
   */
  @JsonProperty("rerank")
  public JsonField<DatasetsSearchParamsRerank> rerank() {
    return rerank;
  }

  /**
   * 查询扩展配置
   */
  @JsonProperty("queryExtension")
  public JsonField<DatasetsSearchParamsQueryExtension> queryExtension() {
    return queryExtension;
  }

  /**
   * 条数和 token 预算二选一；未指定时默认 topk=20，不设置 token 预算
   */
  @JsonProperty("result")
  public JsonField<DatasetsSearchParamsResult> result() {
    return result;
  }

  /**
   * 账单用途：search 显示知识库搜索，searchTest 显示搜索测试；不影响检索和权限
   * Allowed values: "search", "searchTest".
   */
  @JsonProperty("usageScene")
  public JsonField<String> usageScene() {
    return usageScene;
  }

  public static final class Builder {
    private DatasetsSearchParamsScope scope;
    private DatasetsSearchParamsQuery query;
    private JsonField<DatasetsSearchParamsRetrieval> retrieval = JsonField.ofMissing();
    private JsonField<DatasetsSearchParamsRerank> rerank = JsonField.ofMissing();
    private JsonField<DatasetsSearchParamsQueryExtension> queryExtension = JsonField.ofMissing();
    private JsonField<DatasetsSearchParamsResult> result = JsonField.ofMissing();
    private JsonField<String> usageScene = JsonField.ofMissing();

    private Builder() {}

    /**
     * 搜索范围
     */
    public Builder scope(DatasetsSearchParamsScope value) {
      this.scope = value;
      return this;
    }

    /**
     * 搜索内容
     */
    public Builder query(DatasetsSearchParamsQuery value) {
      this.query = value;
      return this;
    }

    /**
     * 召回配置
     */
    public Builder retrieval(DatasetsSearchParamsRetrieval value) {
      this.retrieval = JsonField.ofNullable(value);
      return this;
    }

    public Builder retrievalField(JsonField<DatasetsSearchParamsRetrieval> field) {
      this.retrieval = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder retrievalNull() {
      this.retrieval = JsonField.ofNull();
      return this;
    }

    public Builder omitRetrieval() {
      this.retrieval = JsonField.ofMissing();
      return this;
    }

    /**
     * 重排配置。省略时单模型默认不重排，跨多索引模型联合检索（非全文检索且含文本查询）将自动使用系统默认重排模型融合（未配置默认重排模型或无使用权限时直接报错）；显式传入 enabled=false 仅支持单索引模型或纯全文检索，跨不同索引模型非全文检索将拒绝执行；关闭时不能传模型或权重
     */
    public Builder rerank(DatasetsSearchParamsRerank value) {
      this.rerank = JsonField.ofNullable(value);
      return this;
    }

    public Builder rerankField(JsonField<DatasetsSearchParamsRerank> field) {
      this.rerank = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder rerankNull() {
      this.rerank = JsonField.ofNull();
      return this;
    }

    public Builder omitRerank() {
      this.rerank = JsonField.ofMissing();
      return this;
    }

    /**
     * 查询扩展配置
     */
    public Builder queryExtension(DatasetsSearchParamsQueryExtension value) {
      this.queryExtension = JsonField.ofNullable(value);
      return this;
    }

    public Builder queryExtensionField(JsonField<DatasetsSearchParamsQueryExtension> field) {
      this.queryExtension = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder queryExtensionNull() {
      this.queryExtension = JsonField.ofNull();
      return this;
    }

    public Builder omitQueryExtension() {
      this.queryExtension = JsonField.ofMissing();
      return this;
    }

    /**
     * 条数和 token 预算二选一；未指定时默认 topk=20，不设置 token 预算
     */
    public Builder result(DatasetsSearchParamsResult value) {
      this.result = JsonField.ofNullable(value);
      return this;
    }

    public Builder resultField(JsonField<DatasetsSearchParamsResult> field) {
      this.result = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder resultNull() {
      this.result = JsonField.ofNull();
      return this;
    }

    public Builder omitResult() {
      this.result = JsonField.ofMissing();
      return this;
    }

    /**
     * 账单用途：search 显示知识库搜索，searchTest 显示搜索测试；不影响检索和权限
     * Allowed values: "search", "searchTest".
     */
    public Builder usageScene(String value) {
      this.usageScene = JsonField.ofNullable(value);
      return this;
    }

    public Builder usageSceneField(JsonField<String> field) {
      this.usageScene = field == null ? JsonField.ofMissing() : field;
      return this;
    }

    public Builder usageSceneNull() {
      this.usageScene = JsonField.ofNull();
      return this;
    }

    public Builder omitUsageScene() {
      this.usageScene = JsonField.ofMissing();
      return this;
    }

    public DatasetsSearchParams build() {
      return new DatasetsSearchParams(this);
    }
  }

  /**
   * 集合创建时间范围
   */
  public static final class DatasetsSearchParamsScopeFilterCreateTime {
    @JsonProperty("gte")
    private final JsonField<String> gte;

    @JsonProperty("lte")
    private final JsonField<String> lte;

    private DatasetsSearchParamsScopeFilterCreateTime(Builder builder) {
      this.gte = builder.gte;
      this.lte = builder.lte;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.gte = this.gte;
      b.lte = this.lte;
      return b;
    }

    /**
     * 创建时间下界，含边界
     */
    @JsonProperty("gte")
    public JsonField<String> gte() {
      return gte;
    }

    /**
     * 创建时间上界，含边界
     */
    @JsonProperty("lte")
    public JsonField<String> lte() {
      return lte;
    }

    public static final class Builder {
      private JsonField<String> gte = JsonField.ofMissing();
      private JsonField<String> lte = JsonField.ofMissing();

      private Builder() {}

      /**
       * 创建时间下界，含边界
       */
      public Builder gte(String value) {
        this.gte = JsonField.ofNullable(value);
        return this;
      }

      public Builder gteField(JsonField<String> field) {
        this.gte = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder gteNull() {
        this.gte = JsonField.ofNull();
        return this;
      }

      public Builder omitGte() {
        this.gte = JsonField.ofMissing();
        return this;
      }

      /**
       * 创建时间上界，含边界
       */
      public Builder lte(String value) {
        this.lte = JsonField.ofNullable(value);
        return this;
      }

      public Builder lteField(JsonField<String> field) {
        this.lte = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder lteNull() {
        this.lte = JsonField.ofNull();
        return this;
      }

      public Builder omitLte() {
        this.lte = JsonField.ofMissing();
        return this;
      }

      public DatasetsSearchParamsScopeFilterCreateTime build() {
        return new DatasetsSearchParamsScopeFilterCreateTime(this);
      }
    }
  }

  /**
   * 标签比较值
   */
  public static sealed interface DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value {

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value ofVariant1(String value) {
      return new DatasetsSearchParamsScopeFilterTagsAndItemByTag2ValueValueVariant1(value);
    }

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value ofVariant2(Double value) {
      return new DatasetsSearchParamsScopeFilterTagsAndItemByTag2ValueValueVariant2(value);
    }

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value ofRaw(Object rawValue) {
      return new DatasetsSearchParamsScopeFilterTagsAndItemByTag2ValueRawVariant(rawValue);
    }

    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag2ValueValueVariant1 implements DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value {
      private final String value;

      public DatasetsSearchParamsScopeFilterTagsAndItemByTag2ValueValueVariant1(String value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public String value() {
        return value;
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag2ValueValueVariant2 implements DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value {
      private final Double value;

      public DatasetsSearchParamsScopeFilterTagsAndItemByTag2ValueValueVariant2(Double value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public Double value() {
        return value;
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag2ValueRawVariant implements DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value {
      private final Object value;

      public DatasetsSearchParamsScopeFilterTagsAndItemByTag2ValueRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  /**
   * 匹配的文本或选项
   */
  public static sealed interface DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value {

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value ofVariant1(String value) {
      return new DatasetsSearchParamsScopeFilterTagsAndItemByTag3ValueValueVariant1(value);
    }

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value ofVariant2(List<String> value) {
      return new DatasetsSearchParamsScopeFilterTagsAndItemByTag3ValueValueVariant2(value);
    }

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value ofRaw(Object rawValue) {
      return new DatasetsSearchParamsScopeFilterTagsAndItemByTag3ValueRawVariant(rawValue);
    }

    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag3ValueValueVariant1 implements DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value {
      private final String value;

      public DatasetsSearchParamsScopeFilterTagsAndItemByTag3ValueValueVariant1(String value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public String value() {
        return value;
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag3ValueValueVariant2 implements DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value {
      private final List<String> value;

      public DatasetsSearchParamsScopeFilterTagsAndItemByTag3ValueValueVariant2(List<String> value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public List<String> value() {
        return value;
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag3ValueRawVariant implements DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value {
      private final Object value;

      public DatasetsSearchParamsScopeFilterTagsAndItemByTag3ValueRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  public static sealed interface DatasetsSearchParamsScopeFilterTagsAndItem {

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag.Builder byTagBuilder() {
      return DatasetsSearchParamsScopeFilterTagsAndItemByTag.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag2.Builder byTagBuilder2() {
      return DatasetsSearchParamsScopeFilterTagsAndItemByTag2.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag3.Builder byTagBuilder3() {
      return DatasetsSearchParamsScopeFilterTagsAndItemByTag3.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag4.Builder byTagBuilder4() {
      return DatasetsSearchParamsScopeFilterTagsAndItemByTag4.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsAndItemByTag5.Builder byTagBuilder5() {
      return DatasetsSearchParamsScopeFilterTagsAndItemByTag5.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsAndItem ofRaw(Object rawValue) {
      return new DatasetsSearchParamsScopeFilterTagsAndItemRawVariant(rawValue);
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsAndItem DatasetsSearchParamsScopeFilterTagsAndItemByTag variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag implements DatasetsSearchParamsScopeFilterTagsAndItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      private DatasetsSearchParamsScopeFilterTagsAndItemByTag(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 标签是否为空
       * Allowed values: "$empty", "$notEmpty".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      public static final class Builder {
        private String tag;
        private String op;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 标签是否为空
         * Allowed values: "$empty", "$notEmpty".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsAndItemByTag build() {
          return new DatasetsSearchParamsScopeFilterTagsAndItemByTag(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsAndItem DatasetsSearchParamsScopeFilterTagsAndItemByTag2 variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag2 implements DatasetsSearchParamsScopeFilterTagsAndItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      @JsonProperty("value")
      private final DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value value;

      private DatasetsSearchParamsScopeFilterTagsAndItemByTag2(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
        this.value = Objects.requireNonNull(builder.value, "value must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        b.value = this.value;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 标量比较操作符
       * Allowed values: "$eq", "$ne", "$gt", "$lt", "$gte", "$lte".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      /**
       * 标签比较值
       */
      @JsonProperty("value")
      public DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value value() {
        return value;
      }

      public static final class Builder {
        private String tag;
        private String op;
        private DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value value;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 标量比较操作符
         * Allowed values: "$eq", "$ne", "$gt", "$lt", "$gte", "$lte".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        /**
         * 标签比较值
         */
        public Builder value(DatasetsSearchParamsScopeFilterTagsAndItemByTag2Value value) {
          this.value = value;
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsAndItemByTag2 build() {
          return new DatasetsSearchParamsScopeFilterTagsAndItemByTag2(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsAndItem DatasetsSearchParamsScopeFilterTagsAndItemByTag3 variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag3 implements DatasetsSearchParamsScopeFilterTagsAndItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      @JsonProperty("value")
      private final DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value value;

      private DatasetsSearchParamsScopeFilterTagsAndItemByTag3(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
        this.value = Objects.requireNonNull(builder.value, "value must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        b.value = this.value;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 包含比较操作符
       * Allowed values: "$contains", "$notContains".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      /**
       * 匹配的文本或选项
       */
      @JsonProperty("value")
      public DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value value() {
        return value;
      }

      public static final class Builder {
        private String tag;
        private String op;
        private DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value value;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 包含比较操作符
         * Allowed values: "$contains", "$notContains".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        /**
         * 匹配的文本或选项
         */
        public Builder value(DatasetsSearchParamsScopeFilterTagsAndItemByTag3Value value) {
          this.value = value;
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsAndItemByTag3 build() {
          return new DatasetsSearchParamsScopeFilterTagsAndItemByTag3(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsAndItem DatasetsSearchParamsScopeFilterTagsAndItemByTag4 variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag4 implements DatasetsSearchParamsScopeFilterTagsAndItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      @JsonProperty("value")
      private final String value;

      private DatasetsSearchParamsScopeFilterTagsAndItemByTag4(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
        this.value = Objects.requireNonNull(builder.value, "value must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        b.value = this.value;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 文本匹配操作符
       * Allowed values: "$startsWith", "$endsWith", "$regex".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      /**
       * 文本或正则表达式
       */
      @JsonProperty("value")
      public String value() {
        return value;
      }

      public static final class Builder {
        private String tag;
        private String op;
        private String value;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 文本匹配操作符
         * Allowed values: "$startsWith", "$endsWith", "$regex".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        /**
         * 文本或正则表达式
         */
        public Builder value(String value) {
          this.value = value;
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsAndItemByTag4 build() {
          return new DatasetsSearchParamsScopeFilterTagsAndItemByTag4(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsAndItem DatasetsSearchParamsScopeFilterTagsAndItemByTag5 variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsAndItemByTag5 implements DatasetsSearchParamsScopeFilterTagsAndItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      @JsonProperty("value")
      private final List<String> value;

      private DatasetsSearchParamsScopeFilterTagsAndItemByTag5(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
        this.value = Objects.requireNonNull(builder.value, "value must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        b.value = this.value;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 数组比较操作符
       * Allowed values: "$is", "$isNot", "$in", "$notIn".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      /**
       * 匹配的选项列表
       */
      @JsonProperty("value")
      public List<String> value() {
        return value;
      }

      public static final class Builder {
        private String tag;
        private String op;
        private List<String> value;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 数组比较操作符
         * Allowed values: "$is", "$isNot", "$in", "$notIn".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        /**
         * 匹配的选项列表
         */
        public Builder value(List<String> value) {
          this.value = value == null ? null : List.copyOf(value);
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsAndItemByTag5 build() {
          return new DatasetsSearchParamsScopeFilterTagsAndItemByTag5(this);
        }
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsAndItemRawVariant implements DatasetsSearchParamsScopeFilterTagsAndItem {
      private final Object value;

      public DatasetsSearchParamsScopeFilterTagsAndItemRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  /**
   * 标签比较值
   */
  public static sealed interface DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value {

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value ofVariant1(String value) {
      return new DatasetsSearchParamsScopeFilterTagsOrItemByTag2ValueValueVariant1(value);
    }

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value ofVariant2(Double value) {
      return new DatasetsSearchParamsScopeFilterTagsOrItemByTag2ValueValueVariant2(value);
    }

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value ofRaw(Object rawValue) {
      return new DatasetsSearchParamsScopeFilterTagsOrItemByTag2ValueRawVariant(rawValue);
    }

    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag2ValueValueVariant1 implements DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value {
      private final String value;

      public DatasetsSearchParamsScopeFilterTagsOrItemByTag2ValueValueVariant1(String value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public String value() {
        return value;
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag2ValueValueVariant2 implements DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value {
      private final Double value;

      public DatasetsSearchParamsScopeFilterTagsOrItemByTag2ValueValueVariant2(Double value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public Double value() {
        return value;
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag2ValueRawVariant implements DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value {
      private final Object value;

      public DatasetsSearchParamsScopeFilterTagsOrItemByTag2ValueRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  /**
   * 匹配的文本或选项
   */
  public static sealed interface DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value {

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value ofVariant1(String value) {
      return new DatasetsSearchParamsScopeFilterTagsOrItemByTag3ValueValueVariant1(value);
    }

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value ofVariant2(List<String> value) {
      return new DatasetsSearchParamsScopeFilterTagsOrItemByTag3ValueValueVariant2(value);
    }

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value ofRaw(Object rawValue) {
      return new DatasetsSearchParamsScopeFilterTagsOrItemByTag3ValueRawVariant(rawValue);
    }

    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag3ValueValueVariant1 implements DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value {
      private final String value;

      public DatasetsSearchParamsScopeFilterTagsOrItemByTag3ValueValueVariant1(String value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public String value() {
        return value;
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag3ValueValueVariant2 implements DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value {
      private final List<String> value;

      public DatasetsSearchParamsScopeFilterTagsOrItemByTag3ValueValueVariant2(List<String> value) {
        this.value = Objects.requireNonNull(value, "value must not be null");
      }

      @JsonValue
      public List<String> value() {
        return value;
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag3ValueRawVariant implements DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value {
      private final Object value;

      public DatasetsSearchParamsScopeFilterTagsOrItemByTag3ValueRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  public static sealed interface DatasetsSearchParamsScopeFilterTagsOrItem {

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag.Builder byTagBuilder() {
      return DatasetsSearchParamsScopeFilterTagsOrItemByTag.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag2.Builder byTagBuilder2() {
      return DatasetsSearchParamsScopeFilterTagsOrItemByTag2.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag3.Builder byTagBuilder3() {
      return DatasetsSearchParamsScopeFilterTagsOrItemByTag3.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag4.Builder byTagBuilder4() {
      return DatasetsSearchParamsScopeFilterTagsOrItemByTag4.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsOrItemByTag5.Builder byTagBuilder5() {
      return DatasetsSearchParamsScopeFilterTagsOrItemByTag5.builder();
    }

    static DatasetsSearchParamsScopeFilterTagsOrItem ofRaw(Object rawValue) {
      return new DatasetsSearchParamsScopeFilterTagsOrItemRawVariant(rawValue);
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsOrItem DatasetsSearchParamsScopeFilterTagsOrItemByTag variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag implements DatasetsSearchParamsScopeFilterTagsOrItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      private DatasetsSearchParamsScopeFilterTagsOrItemByTag(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 标签是否为空
       * Allowed values: "$empty", "$notEmpty".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      public static final class Builder {
        private String tag;
        private String op;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 标签是否为空
         * Allowed values: "$empty", "$notEmpty".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsOrItemByTag build() {
          return new DatasetsSearchParamsScopeFilterTagsOrItemByTag(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsOrItem DatasetsSearchParamsScopeFilterTagsOrItemByTag2 variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag2 implements DatasetsSearchParamsScopeFilterTagsOrItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      @JsonProperty("value")
      private final DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value value;

      private DatasetsSearchParamsScopeFilterTagsOrItemByTag2(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
        this.value = Objects.requireNonNull(builder.value, "value must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        b.value = this.value;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 标量比较操作符
       * Allowed values: "$eq", "$ne", "$gt", "$lt", "$gte", "$lte".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      /**
       * 标签比较值
       */
      @JsonProperty("value")
      public DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value value() {
        return value;
      }

      public static final class Builder {
        private String tag;
        private String op;
        private DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value value;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 标量比较操作符
         * Allowed values: "$eq", "$ne", "$gt", "$lt", "$gte", "$lte".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        /**
         * 标签比较值
         */
        public Builder value(DatasetsSearchParamsScopeFilterTagsOrItemByTag2Value value) {
          this.value = value;
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsOrItemByTag2 build() {
          return new DatasetsSearchParamsScopeFilterTagsOrItemByTag2(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsOrItem DatasetsSearchParamsScopeFilterTagsOrItemByTag3 variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag3 implements DatasetsSearchParamsScopeFilterTagsOrItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      @JsonProperty("value")
      private final DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value value;

      private DatasetsSearchParamsScopeFilterTagsOrItemByTag3(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
        this.value = Objects.requireNonNull(builder.value, "value must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        b.value = this.value;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 包含比较操作符
       * Allowed values: "$contains", "$notContains".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      /**
       * 匹配的文本或选项
       */
      @JsonProperty("value")
      public DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value value() {
        return value;
      }

      public static final class Builder {
        private String tag;
        private String op;
        private DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value value;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 包含比较操作符
         * Allowed values: "$contains", "$notContains".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        /**
         * 匹配的文本或选项
         */
        public Builder value(DatasetsSearchParamsScopeFilterTagsOrItemByTag3Value value) {
          this.value = value;
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsOrItemByTag3 build() {
          return new DatasetsSearchParamsScopeFilterTagsOrItemByTag3(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsOrItem DatasetsSearchParamsScopeFilterTagsOrItemByTag4 variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag4 implements DatasetsSearchParamsScopeFilterTagsOrItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      @JsonProperty("value")
      private final String value;

      private DatasetsSearchParamsScopeFilterTagsOrItemByTag4(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
        this.value = Objects.requireNonNull(builder.value, "value must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        b.value = this.value;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 文本匹配操作符
       * Allowed values: "$startsWith", "$endsWith", "$regex".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      /**
       * 文本或正则表达式
       */
      @JsonProperty("value")
      public String value() {
        return value;
      }

      public static final class Builder {
        private String tag;
        private String op;
        private String value;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 文本匹配操作符
         * Allowed values: "$startsWith", "$endsWith", "$regex".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        /**
         * 文本或正则表达式
         */
        public Builder value(String value) {
          this.value = value;
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsOrItemByTag4 build() {
          return new DatasetsSearchParamsScopeFilterTagsOrItemByTag4(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsScopeFilterTagsOrItem DatasetsSearchParamsScopeFilterTagsOrItemByTag5 variant.
     */
    public static final class DatasetsSearchParamsScopeFilterTagsOrItemByTag5 implements DatasetsSearchParamsScopeFilterTagsOrItem {
      @JsonProperty("tag")
      private final String tag;

      @JsonProperty("op")
      private final String op;

      @JsonProperty("value")
      private final List<String> value;

      private DatasetsSearchParamsScopeFilterTagsOrItemByTag5(Builder builder) {
        this.tag = Objects.requireNonNull(builder.tag, "tag must not be null");
        this.op = Objects.requireNonNull(builder.op, "op must not be null");
        this.value = Objects.requireNonNull(builder.value, "value must not be null");
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.tag = this.tag;
        b.op = this.op;
        b.value = this.value;
        return b;
      }

      /**
       * 标签名称
       */
      @JsonProperty("tag")
      public String tag() {
        return tag;
      }

      /**
       * 数组比较操作符
       * Allowed values: "$is", "$isNot", "$in", "$notIn".
       */
      @JsonProperty("op")
      public String op() {
        return op;
      }

      /**
       * 匹配的选项列表
       */
      @JsonProperty("value")
      public List<String> value() {
        return value;
      }

      public static final class Builder {
        private String tag;
        private String op;
        private List<String> value;

        private Builder() {}

        /**
         * 标签名称
         */
        public Builder tag(String value) {
          this.tag = value;
          return this;
        }

        /**
         * 数组比较操作符
         * Allowed values: "$is", "$isNot", "$in", "$notIn".
         */
        public Builder op(String value) {
          this.op = value;
          return this;
        }

        /**
         * 匹配的选项列表
         */
        public Builder value(List<String> value) {
          this.value = value == null ? null : List.copyOf(value);
          return this;
        }

        public DatasetsSearchParamsScopeFilterTagsOrItemByTag5 build() {
          return new DatasetsSearchParamsScopeFilterTagsOrItemByTag5(this);
        }
      }
    }

    public static final class DatasetsSearchParamsScopeFilterTagsOrItemRawVariant implements DatasetsSearchParamsScopeFilterTagsOrItem {
      private final Object value;

      public DatasetsSearchParamsScopeFilterTagsOrItemRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  /**
   * 标签条件；and 与 or 两组之间求交集
   */
  public static final class DatasetsSearchParamsScopeFilterTags {
    @JsonProperty("and")
    private final JsonField<List<DatasetsSearchParamsScopeFilterTagsAndItem>> and;

    @JsonProperty("or")
    private final JsonField<List<DatasetsSearchParamsScopeFilterTagsOrItem>> or;

    private DatasetsSearchParamsScopeFilterTags(Builder builder) {
      this.and = builder.and;
      this.or = builder.or;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.and = this.and;
      b.or = this.or;
      return b;
    }

    /**
     * 全部满足的标签条件
     */
    @JsonProperty("and")
    public JsonField<List<DatasetsSearchParamsScopeFilterTagsAndItem>> and() {
      return and;
    }

    /**
     * 至少满足一项的标签条件
     */
    @JsonProperty("or")
    public JsonField<List<DatasetsSearchParamsScopeFilterTagsOrItem>> or() {
      return or;
    }

    public static final class Builder {
      private JsonField<List<DatasetsSearchParamsScopeFilterTagsAndItem>> and = JsonField.ofMissing();
      private JsonField<List<DatasetsSearchParamsScopeFilterTagsOrItem>> or = JsonField.ofMissing();

      private Builder() {}

      /**
       * 全部满足的标签条件
       */
      public Builder and(List<DatasetsSearchParamsScopeFilterTagsAndItem> value) {
        this.and = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
        return this;
      }

      public Builder andField(JsonField<List<DatasetsSearchParamsScopeFilterTagsAndItem>> field) {
        this.and = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder andNull() {
        this.and = JsonField.ofNull();
        return this;
      }

      public Builder omitAnd() {
        this.and = JsonField.ofMissing();
        return this;
      }

      /**
       * 至少满足一项的标签条件
       */
      public Builder or(List<DatasetsSearchParamsScopeFilterTagsOrItem> value) {
        this.or = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
        return this;
      }

      public Builder orField(JsonField<List<DatasetsSearchParamsScopeFilterTagsOrItem>> field) {
        this.or = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder orNull() {
        this.or = JsonField.ofNull();
        return this;
      }

      public Builder omitOr() {
        this.or = JsonField.ofMissing();
        return this;
      }

      public DatasetsSearchParamsScopeFilterTags build() {
        return new DatasetsSearchParamsScopeFilterTags(this);
      }
    }
  }

  /**
   * 集合与标签筛选，需要服务端提供筛选能力
   */
  public static final class DatasetsSearchParamsScopeFilter {
    @JsonProperty("collectionIds")
    private final JsonField<List<String>> collectionIds;

    @JsonProperty("createTime")
    private final JsonField<DatasetsSearchParamsScopeFilterCreateTime> createTime;

    @JsonProperty("tags")
    private final JsonField<DatasetsSearchParamsScopeFilterTags> tags;

    private DatasetsSearchParamsScopeFilter(Builder builder) {
      this.collectionIds = builder.collectionIds;
      this.createTime = builder.createTime;
      this.tags = builder.tags;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.collectionIds = this.collectionIds;
      b.createTime = this.createTime;
      b.tags = this.tags;
      return b;
    }

    /**
     * 限制在这些集合或目录内搜索，与其他筛选条件求交集
     */
    @JsonProperty("collectionIds")
    public JsonField<List<String>> collectionIds() {
      return collectionIds;
    }

    /**
     * 集合创建时间范围
     */
    @JsonProperty("createTime")
    public JsonField<DatasetsSearchParamsScopeFilterCreateTime> createTime() {
      return createTime;
    }

    /**
     * 标签条件；and 与 or 两组之间求交集
     */
    @JsonProperty("tags")
    public JsonField<DatasetsSearchParamsScopeFilterTags> tags() {
      return tags;
    }

    public static final class Builder {
      private JsonField<List<String>> collectionIds = JsonField.ofMissing();
      private JsonField<DatasetsSearchParamsScopeFilterCreateTime> createTime = JsonField.ofMissing();
      private JsonField<DatasetsSearchParamsScopeFilterTags> tags = JsonField.ofMissing();

      private Builder() {}

      /**
       * 限制在这些集合或目录内搜索，与其他筛选条件求交集
       */
      public Builder collectionIds(List<String> value) {
        this.collectionIds = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
        return this;
      }

      public Builder collectionIdsField(JsonField<List<String>> field) {
        this.collectionIds = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder collectionIdsNull() {
        this.collectionIds = JsonField.ofNull();
        return this;
      }

      public Builder omitCollectionIds() {
        this.collectionIds = JsonField.ofMissing();
        return this;
      }

      /**
       * 集合创建时间范围
       */
      public Builder createTime(DatasetsSearchParamsScopeFilterCreateTime value) {
        this.createTime = JsonField.ofNullable(value);
        return this;
      }

      public Builder createTimeField(JsonField<DatasetsSearchParamsScopeFilterCreateTime> field) {
        this.createTime = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder createTimeNull() {
        this.createTime = JsonField.ofNull();
        return this;
      }

      public Builder omitCreateTime() {
        this.createTime = JsonField.ofMissing();
        return this;
      }

      /**
       * 标签条件；and 与 or 两组之间求交集
       */
      public Builder tags(DatasetsSearchParamsScopeFilterTags value) {
        this.tags = JsonField.ofNullable(value);
        return this;
      }

      public Builder tagsField(JsonField<DatasetsSearchParamsScopeFilterTags> field) {
        this.tags = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder tagsNull() {
        this.tags = JsonField.ofNull();
        return this;
      }

      public Builder omitTags() {
        this.tags = JsonField.ofMissing();
        return this;
      }

      public DatasetsSearchParamsScopeFilter build() {
        return new DatasetsSearchParamsScopeFilter(this);
      }
    }
  }

  /**
   * 搜索范围
   */
  public static final class DatasetsSearchParamsScope {
    @JsonProperty("datasetIds")
    private final List<String> datasetIds;

    @JsonProperty("filter")
    private final JsonField<DatasetsSearchParamsScopeFilter> filter;

    private DatasetsSearchParamsScope(Builder builder) {
      this.datasetIds = Objects.requireNonNull(builder.datasetIds, "datasetIds must not be null");
      this.filter = builder.filter;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.datasetIds = this.datasetIds;
      b.filter = this.filter;
      return b;
    }

    /**
     * 目标知识库 ID，最多 100 个；服务端去重，逐个校验读取权限；支持不同索引模型的知识库联合检索，单次检索最多支持 10 种不同的索引模型
     */
    @JsonProperty("datasetIds")
    public List<String> datasetIds() {
      return datasetIds;
    }

    /**
     * 集合与标签筛选，需要服务端提供筛选能力
     */
    @JsonProperty("filter")
    public JsonField<DatasetsSearchParamsScopeFilter> filter() {
      return filter;
    }

    public static final class Builder {
      private List<String> datasetIds;
      private JsonField<DatasetsSearchParamsScopeFilter> filter = JsonField.ofMissing();

      private Builder() {}

      /**
       * 目标知识库 ID，最多 100 个；服务端去重，逐个校验读取权限；支持不同索引模型的知识库联合检索，单次检索最多支持 10 种不同的索引模型
       */
      public Builder datasetIds(List<String> value) {
        this.datasetIds = value == null ? null : List.copyOf(value);
        return this;
      }

      /**
       * 集合与标签筛选，需要服务端提供筛选能力
       */
      public Builder filter(DatasetsSearchParamsScopeFilter value) {
        this.filter = JsonField.ofNullable(value);
        return this;
      }

      public Builder filterField(JsonField<DatasetsSearchParamsScopeFilter> field) {
        this.filter = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder filterNull() {
        this.filter = JsonField.ofNull();
        return this;
      }

      public Builder omitFilter() {
        this.filter = JsonField.ofMissing();
        return this;
      }

      public DatasetsSearchParamsScope build() {
        return new DatasetsSearchParamsScope(this);
      }
    }
  }

  /**
   * 搜索内容
   */
  public static sealed interface DatasetsSearchParamsQuery {

    static DatasetsSearchParamsQueryByText.Builder byTextBuilder() {
      return DatasetsSearchParamsQueryByText.builder();
    }

    static DatasetsSearchParamsQueryByImageKeys.Builder byImageKeysBuilder() {
      return DatasetsSearchParamsQueryByImageKeys.builder();
    }

    static DatasetsSearchParamsQuery ofRaw(Object rawValue) {
      return new DatasetsSearchParamsQueryRawVariant(rawValue);
    }

    /**
     * DatasetsSearchParamsQuery DatasetsSearchParamsQueryByText variant.
     */
    public static final class DatasetsSearchParamsQueryByText implements DatasetsSearchParamsQuery {
      @JsonProperty("text")
      private final String text;

      @JsonProperty("imageKeys")
      private final JsonField<List<String>> imageKeys;

      private DatasetsSearchParamsQueryByText(Builder builder) {
        this.text = Objects.requireNonNull(builder.text, "text must not be null");
        this.imageKeys = builder.imageKeys;
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.text = this.text;
        b.imageKeys = this.imageKeys;
        return b;
      }

      /**
       * 查询文本，trim 后最多 10000 字符；与图片至少提供一项
       */
      @JsonProperty("text")
      public String text() {
        return text;
      }

      /**
       * 本团队上传的临时图片对象 key，最多 10 张
       */
      @JsonProperty("imageKeys")
      public JsonField<List<String>> imageKeys() {
        return imageKeys;
      }

      public static final class Builder {
        private String text;
        private JsonField<List<String>> imageKeys = JsonField.ofMissing();

        private Builder() {}

        /**
         * 查询文本，trim 后最多 10000 字符；与图片至少提供一项
         */
        public Builder text(String value) {
          this.text = value;
          return this;
        }

        /**
         * 本团队上传的临时图片对象 key，最多 10 张
         */
        public Builder imageKeys(List<String> value) {
          this.imageKeys = value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value));
          return this;
        }

        public Builder imageKeysField(JsonField<List<String>> field) {
          this.imageKeys = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder imageKeysNull() {
          this.imageKeys = JsonField.ofNull();
          return this;
        }

        public Builder omitImageKeys() {
          this.imageKeys = JsonField.ofMissing();
          return this;
        }

        public DatasetsSearchParamsQueryByText build() {
          return new DatasetsSearchParamsQueryByText(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsQuery DatasetsSearchParamsQueryByImageKeys variant.
     */
    public static final class DatasetsSearchParamsQueryByImageKeys implements DatasetsSearchParamsQuery {
      @JsonProperty("imageKeys")
      private final List<String> imageKeys;

      @JsonProperty("text")
      private final JsonField<String> text;

      private DatasetsSearchParamsQueryByImageKeys(Builder builder) {
        this.imageKeys = Objects.requireNonNull(builder.imageKeys, "imageKeys must not be null");
        this.text = builder.text;
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.imageKeys = this.imageKeys;
        b.text = this.text;
        return b;
      }

      /**
       * 本团队上传的临时图片对象 key，最多 10 张
       */
      @JsonProperty("imageKeys")
      public List<String> imageKeys() {
        return imageKeys;
      }

      /**
       * 查询文本，trim 后最多 10000 字符；与图片至少提供一项
       */
      @JsonProperty("text")
      public JsonField<String> text() {
        return text;
      }

      public static final class Builder {
        private List<String> imageKeys;
        private JsonField<String> text = JsonField.ofMissing();

        private Builder() {}

        /**
         * 本团队上传的临时图片对象 key，最多 10 张
         */
        public Builder imageKeys(List<String> value) {
          this.imageKeys = value == null ? null : List.copyOf(value);
          return this;
        }

        /**
         * 查询文本，trim 后最多 10000 字符；与图片至少提供一项
         */
        public Builder text(String value) {
          this.text = JsonField.ofNullable(value);
          return this;
        }

        public Builder textField(JsonField<String> field) {
          this.text = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder textNull() {
          this.text = JsonField.ofNull();
          return this;
        }

        public Builder omitText() {
          this.text = JsonField.ofMissing();
          return this;
        }

        public DatasetsSearchParamsQueryByImageKeys build() {
          return new DatasetsSearchParamsQueryByImageKeys(this);
        }
      }
    }

    public static final class DatasetsSearchParamsQueryRawVariant implements DatasetsSearchParamsQuery {
      private final Object value;

      public DatasetsSearchParamsQueryRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  /**
   * 召回配置
   */
  public static final class DatasetsSearchParamsRetrieval {
    @JsonProperty("mode")
    private final JsonField<String> mode;

    @JsonProperty("embeddingWeight")
    private final JsonField<Double> embeddingWeight;

    private DatasetsSearchParamsRetrieval(Builder builder) {
      this.mode = builder.mode;
      this.embeddingWeight = builder.embeddingWeight;
    }

    public static Builder builder() {
      return new Builder();
    }

    public Builder toBuilder() {
      Builder b = new Builder();
      b.mode = this.mode;
      b.embeddingWeight = this.embeddingWeight;
      return b;
    }

    /**
     * embedding、fullTextRecall 或 mixedRecall
     * Allowed values: "embedding", "fullTextRecall", "mixedRecall".
     */
    @JsonProperty("mode")
    public JsonField<String> mode() {
      return mode;
    }

    /**
     * 混合检索中向量结果的融合权重
     */
    @JsonProperty("embeddingWeight")
    public JsonField<Double> embeddingWeight() {
      return embeddingWeight;
    }

    public static final class Builder {
      private JsonField<String> mode = JsonField.ofMissing();
      private JsonField<Double> embeddingWeight = JsonField.ofMissing();

      private Builder() {}

      /**
       * embedding、fullTextRecall 或 mixedRecall
       * Allowed values: "embedding", "fullTextRecall", "mixedRecall".
       */
      public Builder mode(String value) {
        this.mode = JsonField.ofNullable(value);
        return this;
      }

      public Builder modeField(JsonField<String> field) {
        this.mode = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder modeNull() {
        this.mode = JsonField.ofNull();
        return this;
      }

      public Builder omitMode() {
        this.mode = JsonField.ofMissing();
        return this;
      }

      /**
       * 混合检索中向量结果的融合权重
       */
      public Builder embeddingWeight(Double value) {
        this.embeddingWeight = JsonField.ofNullable(value);
        return this;
      }

      public Builder embeddingWeightField(JsonField<Double> field) {
        this.embeddingWeight = field == null ? JsonField.ofMissing() : field;
        return this;
      }

      public Builder embeddingWeightNull() {
        this.embeddingWeight = JsonField.ofNull();
        return this;
      }

      public Builder omitEmbeddingWeight() {
        this.embeddingWeight = JsonField.ofMissing();
        return this;
      }

      public DatasetsSearchParamsRetrieval build() {
        return new DatasetsSearchParamsRetrieval(this);
      }
    }
  }

  /**
   * 重排配置。省略时单模型默认不重排，跨多索引模型联合检索（非全文检索且含文本查询）将自动使用系统默认重排模型融合（未配置默认重排模型或无使用权限时直接报错）；显式传入 enabled=false 仅支持单索引模型或纯全文检索，跨不同索引模型非全文检索将拒绝执行；关闭时不能传模型或权重
   */
  public static sealed interface DatasetsSearchParamsRerank {

    static DatasetsSearchParamsRerankByEnabled.Builder byEnabledBuilder() {
      return DatasetsSearchParamsRerankByEnabled.builder();
    }

    static DatasetsSearchParamsRerankByEnabled2.Builder byEnabledBuilder2() {
      return DatasetsSearchParamsRerankByEnabled2.builder();
    }

    static DatasetsSearchParamsRerank ofRaw(Object rawValue) {
      return new DatasetsSearchParamsRerankRawVariant(rawValue);
    }

    /**
     * DatasetsSearchParamsRerank DatasetsSearchParamsRerankByEnabled variant.
     */
    public static final class DatasetsSearchParamsRerankByEnabled implements DatasetsSearchParamsRerank {
      @JsonProperty("enabled")
      private final Boolean enabled;

      private DatasetsSearchParamsRerankByEnabled(Builder builder) {
        this.enabled = Boolean.FALSE;
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();

        return b;
      }

      /**
       * 显式关闭重排（仅单索引模型或纯全文检索支持；跨不同索引模型非全文检索将报错）
       * Fixed value: false.
       */
      @JsonProperty("enabled")
      public Boolean enabled() {
        return enabled;
      }

      public static final class Builder {


        private Builder() {}



        public DatasetsSearchParamsRerankByEnabled build() {
          return new DatasetsSearchParamsRerankByEnabled(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsRerank DatasetsSearchParamsRerankByEnabled2 variant.
     */
    public static final class DatasetsSearchParamsRerankByEnabled2 implements DatasetsSearchParamsRerank {
      @JsonProperty("enabled")
      private final Boolean enabled;

      @JsonProperty("modelId")
      private final JsonField<String> modelId;

      @JsonProperty("candidateNum")
      private final JsonField<Long> candidateNum;

      @JsonProperty("weight")
      private final JsonField<Double> weight;

      private DatasetsSearchParamsRerankByEnabled2(Builder builder) {
        this.enabled = Boolean.TRUE;
        this.modelId = builder.modelId;
        this.candidateNum = builder.candidateNum;
        this.weight = builder.weight;
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.modelId = this.modelId;
        b.candidateNum = this.candidateNum;
        b.weight = this.weight;
        return b;
      }

      /**
       * 启用重排
       * Fixed value: true.
       */
      @JsonProperty("enabled")
      public Boolean enabled() {
        return enabled;
      }

      /**
       * 模型 ID；省略时使用有权调用的默认模型
       */
      @JsonProperty("modelId")
      public JsonField<String> modelId() {
        return modelId;
      }

      /**
       * 重排候选数，范围 10–100；省略时使用默认值 100
       */
      @JsonProperty("candidateNum")
      public JsonField<Long> candidateNum() {
        return candidateNum;
      }

      /**
       * 重排结果的融合权重
       */
      @JsonProperty("weight")
      public JsonField<Double> weight() {
        return weight;
      }

      public static final class Builder {
        private JsonField<String> modelId = JsonField.ofMissing();
        private JsonField<Long> candidateNum = JsonField.ofMissing();
        private JsonField<Double> weight = JsonField.ofMissing();

        private Builder() {}

        /**
         * 模型 ID；省略时使用有权调用的默认模型
         */
        public Builder modelId(String value) {
          this.modelId = JsonField.ofNullable(value);
          return this;
        }

        public Builder modelIdField(JsonField<String> field) {
          this.modelId = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder modelIdNull() {
          this.modelId = JsonField.ofNull();
          return this;
        }

        public Builder omitModelId() {
          this.modelId = JsonField.ofMissing();
          return this;
        }

        /**
         * 重排候选数，范围 10–100；省略时使用默认值 100
         */
        public Builder candidateNum(Long value) {
          this.candidateNum = JsonField.ofNullable(value);
          return this;
        }

        public Builder candidateNum(int value) {
          this.candidateNum = JsonField.of(Long.valueOf(value));
          return this;
        }

        public Builder candidateNumField(JsonField<Long> field) {
          this.candidateNum = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder candidateNumNull() {
          this.candidateNum = JsonField.ofNull();
          return this;
        }

        public Builder omitCandidateNum() {
          this.candidateNum = JsonField.ofMissing();
          return this;
        }

        /**
         * 重排结果的融合权重
         */
        public Builder weight(Double value) {
          this.weight = JsonField.ofNullable(value);
          return this;
        }

        public Builder weightField(JsonField<Double> field) {
          this.weight = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder weightNull() {
          this.weight = JsonField.ofNull();
          return this;
        }

        public Builder omitWeight() {
          this.weight = JsonField.ofMissing();
          return this;
        }

        public DatasetsSearchParamsRerankByEnabled2 build() {
          return new DatasetsSearchParamsRerankByEnabled2(this);
        }
      }
    }

    public static final class DatasetsSearchParamsRerankRawVariant implements DatasetsSearchParamsRerank {
      private final Object value;

      public DatasetsSearchParamsRerankRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  /**
   * 查询扩展配置
   */
  public static sealed interface DatasetsSearchParamsQueryExtension {

    static DatasetsSearchParamsQueryExtensionByEnabled.Builder byEnabledBuilder() {
      return DatasetsSearchParamsQueryExtensionByEnabled.builder();
    }

    static DatasetsSearchParamsQueryExtensionByEnabled2.Builder byEnabledBuilder2() {
      return DatasetsSearchParamsQueryExtensionByEnabled2.builder();
    }

    static DatasetsSearchParamsQueryExtension ofRaw(Object rawValue) {
      return new DatasetsSearchParamsQueryExtensionRawVariant(rawValue);
    }

    /**
     * DatasetsSearchParamsQueryExtension DatasetsSearchParamsQueryExtensionByEnabled variant.
     */
    public static final class DatasetsSearchParamsQueryExtensionByEnabled implements DatasetsSearchParamsQueryExtension {
      @JsonProperty("enabled")
      private final Boolean enabled;

      private DatasetsSearchParamsQueryExtensionByEnabled(Builder builder) {
        this.enabled = Boolean.FALSE;
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();

        return b;
      }

      /**
       * 关闭查询扩展
       * Fixed value: false.
       */
      @JsonProperty("enabled")
      public Boolean enabled() {
        return enabled;
      }

      public static final class Builder {


        private Builder() {}



        public DatasetsSearchParamsQueryExtensionByEnabled build() {
          return new DatasetsSearchParamsQueryExtensionByEnabled(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsQueryExtension DatasetsSearchParamsQueryExtensionByEnabled2 variant.
     */
    public static final class DatasetsSearchParamsQueryExtensionByEnabled2 implements DatasetsSearchParamsQueryExtension {
      @JsonProperty("enabled")
      private final Boolean enabled;

      @JsonProperty("modelId")
      private final JsonField<String> modelId;

      @JsonProperty("background")
      private final JsonField<String> background;

      private DatasetsSearchParamsQueryExtensionByEnabled2(Builder builder) {
        this.enabled = Boolean.TRUE;
        this.modelId = builder.modelId;
        this.background = builder.background;
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.modelId = this.modelId;
        b.background = this.background;
        return b;
      }

      /**
       * 启用查询扩展
       * Fixed value: true.
       */
      @JsonProperty("enabled")
      public Boolean enabled() {
        return enabled;
      }

      /**
       * 模型 ID；省略时使用有权调用的默认模型
       */
      @JsonProperty("modelId")
      public JsonField<String> modelId() {
        return modelId;
      }

      /**
       * 帮助模型理解查询的背景信息
       */
      @JsonProperty("background")
      public JsonField<String> background() {
        return background;
      }

      public static final class Builder {
        private JsonField<String> modelId = JsonField.ofMissing();
        private JsonField<String> background = JsonField.ofMissing();

        private Builder() {}

        /**
         * 模型 ID；省略时使用有权调用的默认模型
         */
        public Builder modelId(String value) {
          this.modelId = JsonField.ofNullable(value);
          return this;
        }

        public Builder modelIdField(JsonField<String> field) {
          this.modelId = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder modelIdNull() {
          this.modelId = JsonField.ofNull();
          return this;
        }

        public Builder omitModelId() {
          this.modelId = JsonField.ofMissing();
          return this;
        }

        /**
         * 帮助模型理解查询的背景信息
         */
        public Builder background(String value) {
          this.background = JsonField.ofNullable(value);
          return this;
        }

        public Builder backgroundField(JsonField<String> field) {
          this.background = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder backgroundNull() {
          this.background = JsonField.ofNull();
          return this;
        }

        public Builder omitBackground() {
          this.background = JsonField.ofMissing();
          return this;
        }

        public DatasetsSearchParamsQueryExtensionByEnabled2 build() {
          return new DatasetsSearchParamsQueryExtensionByEnabled2(this);
        }
      }
    }

    public static final class DatasetsSearchParamsQueryExtensionRawVariant implements DatasetsSearchParamsQueryExtension {
      private final Object value;

      public DatasetsSearchParamsQueryExtensionRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }

  /**
   * 条数和 token 预算二选一；未指定时默认 topk=20，不设置 token 预算
   */
  public static sealed interface DatasetsSearchParamsResult {

    static DatasetsSearchParamsResultByMaxTokens.Builder byMaxTokensBuilder() {
      return DatasetsSearchParamsResultByMaxTokens.builder();
    }

    static DatasetsSearchParamsResultVariant2.Builder variant2Builder() {
      return DatasetsSearchParamsResultVariant2.builder();
    }

    static DatasetsSearchParamsResult ofRaw(Object rawValue) {
      return new DatasetsSearchParamsResultRawVariant(rawValue);
    }

    /**
     * DatasetsSearchParamsResult DatasetsSearchParamsResultByMaxTokens variant.
     */
    public static final class DatasetsSearchParamsResultByMaxTokens implements DatasetsSearchParamsResult {
      @JsonProperty("maxTokens")
      private final Long maxTokens;

      @JsonProperty("similarity")
      private final JsonField<Double> similarity;

      private DatasetsSearchParamsResultByMaxTokens(Builder builder) {
        this.maxTokens = Objects.requireNonNull(builder.maxTokens, "maxTokens must not be null");
        this.similarity = builder.similarity;
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.maxTokens = this.maxTokens;
        b.similarity = this.similarity;
        return b;
      }

      /**
       * 结果总 token 预算，无业务上限；保留完整数据块，最后一块可能使预算超出
       */
      @JsonProperty("maxTokens")
      public Long maxTokens() {
        return maxTokens;
      }

      /**
       * 沿用检索分数阈值语义；仅在显式开启重排或单索引模型语义检索时生效，跨模型自动重排时跳过阈值过滤，是否生效以 usingSimilarityFilter 为准
       */
      @JsonProperty("similarity")
      public JsonField<Double> similarity() {
        return similarity;
      }

      public static final class Builder {
        private Long maxTokens;
        private JsonField<Double> similarity = JsonField.ofMissing();

        private Builder() {}

        /**
         * 结果总 token 预算，无业务上限；保留完整数据块，最后一块可能使预算超出
         */
        public Builder maxTokens(Long value) {
          this.maxTokens = value;
          return this;
        }

        public Builder maxTokens(int value) {
          this.maxTokens = Long.valueOf(value);
          return this;
        }

        /**
         * 沿用检索分数阈值语义；仅在显式开启重排或单索引模型语义检索时生效，跨模型自动重排时跳过阈值过滤，是否生效以 usingSimilarityFilter 为准
         */
        public Builder similarity(Double value) {
          this.similarity = JsonField.ofNullable(value);
          return this;
        }

        public Builder similarityField(JsonField<Double> field) {
          this.similarity = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder similarityNull() {
          this.similarity = JsonField.ofNull();
          return this;
        }

        public Builder omitSimilarity() {
          this.similarity = JsonField.ofMissing();
          return this;
        }

        public DatasetsSearchParamsResultByMaxTokens build() {
          return new DatasetsSearchParamsResultByMaxTokens(this);
        }
      }
    }

    /**
     * DatasetsSearchParamsResult DatasetsSearchParamsResultVariant2 variant.
     */
    public static final class DatasetsSearchParamsResultVariant2 implements DatasetsSearchParamsResult {
      @JsonProperty("topk")
      private final JsonField<Long> topk;

      @JsonProperty("similarity")
      private final JsonField<Double> similarity;

      private DatasetsSearchParamsResultVariant2(Builder builder) {
        this.topk = builder.topk;
        this.similarity = builder.similarity;
      }

      public static Builder builder() {
        return new Builder();
      }

      public Builder toBuilder() {
        Builder b = new Builder();
        b.topk = this.topk;
        b.similarity = this.similarity;
        return b;
      }

      /**
       * 返回排序后的前 k 条，范围 1–100；未传两种预算时默认 20，不做 token 过滤
       */
      @JsonProperty("topk")
      public JsonField<Long> topk() {
        return topk;
      }

      /**
       * 沿用检索分数阈值语义；仅在显式开启重排或单索引模型语义检索时生效，跨模型自动重排时跳过阈值过滤，是否生效以 usingSimilarityFilter 为准
       */
      @JsonProperty("similarity")
      public JsonField<Double> similarity() {
        return similarity;
      }

      public static final class Builder {
        private JsonField<Long> topk = JsonField.ofMissing();
        private JsonField<Double> similarity = JsonField.ofMissing();

        private Builder() {}

        /**
         * 返回排序后的前 k 条，范围 1–100；未传两种预算时默认 20，不做 token 过滤
         */
        public Builder topk(Long value) {
          this.topk = JsonField.ofNullable(value);
          return this;
        }

        public Builder topk(int value) {
          this.topk = JsonField.of(Long.valueOf(value));
          return this;
        }

        public Builder topkField(JsonField<Long> field) {
          this.topk = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder topkNull() {
          this.topk = JsonField.ofNull();
          return this;
        }

        public Builder omitTopk() {
          this.topk = JsonField.ofMissing();
          return this;
        }

        /**
         * 沿用检索分数阈值语义；仅在显式开启重排或单索引模型语义检索时生效，跨模型自动重排时跳过阈值过滤，是否生效以 usingSimilarityFilter 为准
         */
        public Builder similarity(Double value) {
          this.similarity = JsonField.ofNullable(value);
          return this;
        }

        public Builder similarityField(JsonField<Double> field) {
          this.similarity = field == null ? JsonField.ofMissing() : field;
          return this;
        }

        public Builder similarityNull() {
          this.similarity = JsonField.ofNull();
          return this;
        }

        public Builder omitSimilarity() {
          this.similarity = JsonField.ofMissing();
          return this;
        }

        public DatasetsSearchParamsResultVariant2 build() {
          return new DatasetsSearchParamsResultVariant2(this);
        }
      }
    }

    public static final class DatasetsSearchParamsResultRawVariant implements DatasetsSearchParamsResult {
      private final Object value;

      public DatasetsSearchParamsResultRawVariant(Object value) {
        this.value = value;
      }

      @JsonValue
      public Object value() {
        return value;
      }
    }
  }
}
