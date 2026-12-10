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
 * AppsLogsSearchRes represents the response payload for {@code apps.logs.search} (POST /core/app/logs/search).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class AppsLogsSearchRes {
  @JsonProperty("list")
  private List<AppsLogsSearchResListItem> list;

  @JsonProperty("nextCursor")
  private AppsLogsSearchResNextCursor nextCursor;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private AppsLogsSearchRes() {}

  /**
   * 对话日志记录列表，固定返回 50 条
   */
  @JsonProperty("list")
  public List<AppsLogsSearchResListItem> list() {
    return list;
  }

  /**
   * 下一页游标；省略表示已加载全部
   */
  @JsonProperty("nextCursor")
  public AppsLogsSearchResNextCursor nextCursor() {
    return nextCursor;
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
  public static final class AppsLogsSearchResListItemPublishSource {
    @JsonProperty("type")
    private String type;

    @JsonProperty("id")
    private String id;

    @JsonProperty("name")
    private String name;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsSearchResListItemPublishSource() {}

    /**
     * 最近一次运行的调用渠道类型；无法识别时归为 unknown
     * Allowed values: "test", "online", "share", "api", "cronJob", "feishu", "official_account", "wecom", "wechat", "mcp", "mcp_publish", "dingtalk", "unknown".
     */
    @JsonProperty("type")
    public String type() {
      return type;
    }

    /**
     * 渠道记录的数据库 ID；内部入口及无法恢复引用的历史数据可省略
     */
    @JsonProperty("id")
    public String id() {
      return id;
    }

    /**
     * 当前渠道名称，兼容历史来源名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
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
  public static final class AppsLogsSearchResListItemSourceMember {
    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsSearchResListItemSourceMember() {}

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
  public static final class AppsLogsSearchResListItemAuthMember {
    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("status")
    private String status;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsSearchResListItemAuthMember() {}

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
  public static final class AppsLogsSearchResListItem {
    @JsonProperty("publishSource")
    private AppsLogsSearchResListItemPublishSource publishSource;

    @JsonProperty("_id")
    private String id_;

    @JsonProperty("chatId")
    private String chatId;

    @JsonProperty("title")
    private String title;

    @JsonProperty("customTitle")
    private String customTitle;

    @Deprecated
    @JsonProperty("source")
    private String source;

    @Deprecated
    @JsonProperty("sourceName")
    private String sourceName;

    @JsonProperty("updateTime")
    private String updateTime;

    @JsonProperty("createTime")
    private String createTime;

    @JsonProperty("messageCount")
    private Long messageCount;

    @JsonProperty("userGoodFeedbackCount")
    private Long userGoodFeedbackCount;

    @JsonProperty("userBadFeedbackCount")
    private Long userBadFeedbackCount;

    @JsonProperty("customFeedbacksCount")
    private Long customFeedbacksCount;

    @JsonProperty("markCount")
    private Long markCount;

    @JsonProperty("averageResponseTime")
    private Double averageResponseTime;

    @JsonProperty("errorCount")
    private Long errorCount;

    @JsonProperty("totalPoints")
    private Double totalPoints;

    @JsonProperty("outLinkUid")
    private String outLinkUid;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("sourceMember")
    private AppsLogsSearchResListItemSourceMember sourceMember;

    @JsonProperty("authMember")
    private AppsLogsSearchResListItemAuthMember authMember;

    @JsonProperty("versionName")
    private String versionName;

    @JsonProperty("originIp")
    private String originIp;

    @JsonProperty("region")
    private String region;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsSearchResListItem() {}

    @JsonProperty("publishSource")
    public AppsLogsSearchResListItemPublishSource publishSource() {
      return publishSource;
    }

    /**
     * 对话日志 ID
     */
    @JsonProperty("_id")
    public String id_() {
      return id_;
    }

    /**
     * 对话 ID
     */
    @JsonProperty("chatId")
    public String chatId() {
      return chatId;
    }

    /**
     * 对话标题
     */
    @JsonProperty("title")
    public String title() {
      return title;
    }

    /**
     * 自定义对话标题
     */
    @JsonProperty("customTitle")
    public String customTitle() {
      return customTitle;
    }

    /**
     * 旧调用渠道类型，兼容保留；使用 publishSource.type
     * Allowed values: "test", "online", "share", "api", "cronJob", "feishu", "official_account", "wecom", "wechat", "mcp", "mcp_publish", "dingtalk", "unknown".
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("source")
    public String source() {
      return source;
    }

    /**
     * 旧渠道名称，兼容保留；使用 publishSource.name
     * @deprecated Deprecated endpoint or field.
     */
    @Deprecated
    @JsonProperty("sourceName")
    public String sourceName() {
      return sourceName;
    }

    /**
     * 更新时间
     */
    @JsonProperty("updateTime")
    public String updateTime() {
      return updateTime;
    }

    /**
     * 创建时间
     */
    @JsonProperty("createTime")
    public String createTime() {
      return createTime;
    }

    /**
     * 消息数量
     */
    @JsonProperty("messageCount")
    public Long messageCount() {
      return messageCount;
    }

    /**
     * 好评反馈数量
     */
    @JsonProperty("userGoodFeedbackCount")
    public Long userGoodFeedbackCount() {
      return userGoodFeedbackCount;
    }

    /**
     * 差评反馈数量
     */
    @JsonProperty("userBadFeedbackCount")
    public Long userBadFeedbackCount() {
      return userBadFeedbackCount;
    }

    /**
     * 自定义反馈数量
     */
    @JsonProperty("customFeedbacksCount")
    public Long customFeedbacksCount() {
      return customFeedbacksCount;
    }

    /**
     * 标记数量
     */
    @JsonProperty("markCount")
    public Long markCount() {
      return markCount;
    }

    /**
     * 平均响应时间(毫秒)
     */
    @JsonProperty("averageResponseTime")
    public Double averageResponseTime() {
      return averageResponseTime;
    }

    /**
     * 错误次数
     */
    @JsonProperty("errorCount")
    public Long errorCount() {
      return errorCount;
    }

    /**
     * 总积分消耗
     */
    @JsonProperty("totalPoints")
    public Double totalPoints() {
      return totalPoints;
    }

    /**
     * 使用者 ID，外链访客或 API customUid；非空时优先于 tmbId
     */
    @JsonProperty("outLinkUid")
    public String outLinkUid() {
      return outLinkUid;
    }

    /**
     * 本次实际鉴权成员 ID，代理调用时为被代理成员
     */
    @JsonProperty("tmbId")
    public String tmbId() {
      return tmbId;
    }

    /**
     * 来源成员信息（兼容字段，分享来源可能为访客）
     */
    @JsonProperty("sourceMember")
    public AppsLogsSearchResListItemSourceMember sourceMember() {
      return sourceMember;
    }

    /**
     * 按 tmbId 解析的鉴权成员信息，仅用于展示
     */
    @JsonProperty("authMember")
    public AppsLogsSearchResListItemAuthMember authMember() {
      return authMember;
    }

    /**
     * 版本名称
     */
    @JsonProperty("versionName")
    public String versionName() {
      return versionName;
    }

    /**
     * 原始 IP 地址
     */
    @JsonProperty("originIp")
    public String originIp() {
      return originIp;
    }

    /**
     * 区域
     */
    @JsonProperty("region")
    public String region() {
      return region;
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
   * 下一页游标；省略表示已加载全部
   */
  @JsonIgnoreProperties(ignoreUnknown = true)
  public static final class AppsLogsSearchResNextCursor {
    @JsonProperty("timestamp")
    private Long timestamp;

    @JsonProperty("id")
    private String id;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsSearchResNextCursor() {}

    /**
     * 游标时间戳（毫秒）
     */
    @JsonProperty("timestamp")
    public Long timestamp() {
      return timestamp;
    }

    /**
     * 游标日志 ID
     */
    @JsonProperty("id")
    public String id() {
      return id;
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
