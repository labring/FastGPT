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
 * AppsLogsListUsersRes represents the response payload for {@code apps.logs.listUsers} (POST /core/app/logs/getUsers).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class AppsLogsListUsersRes {
  @JsonProperty("total")
  private Double total;

  @JsonProperty("list")
  private List<AppsLogsListUsersResListItem> list;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private AppsLogsListUsersRes() {}

  @JsonProperty("total")
  public Double total() {
    return total;
  }

  @JsonProperty("list")
  public List<AppsLogsListUsersResListItem> list() {
    return list;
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
  public static final class AppsLogsListUsersResListItem {
    @JsonProperty("outLinkUid")
    private String outLinkUid;

    @JsonProperty("tmbId")
    private String tmbId;

    @JsonProperty("name")
    private String name;

    @JsonProperty("avatar")
    private String avatar;

    @JsonProperty("count")
    private Double count;

    private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

    private AppsLogsListUsersResListItem() {}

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
     * 用户名称
     */
    @JsonProperty("name")
    public String name() {
      return name;
    }

    /**
     * 头像
     */
    @JsonProperty("avatar")
    public String avatar() {
      return avatar;
    }

    /**
     * 对话数量
     */
    @JsonProperty("count")
    public Double count() {
      return count;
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
