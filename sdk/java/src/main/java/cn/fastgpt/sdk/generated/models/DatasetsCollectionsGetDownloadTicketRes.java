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
 * DatasetsCollectionsGetDownloadTicketRes represents the response payload for {@code datasets.collections.getDownloadTicket} (POST /core/dataset/collection/getDownloadTicket).
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public final class DatasetsCollectionsGetDownloadTicketRes {
  @JsonProperty("ticket")
  private String ticket;

  @JsonProperty("expiresAt")
  private String expiresAt;

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private DatasetsCollectionsGetDownloadTicketRes() {}

  /**
   * 短效一次性下载凭证
   */
  @JsonProperty("ticket")
  public String ticket() {
    return ticket;
  }

  /**
   * 凭证过期时间
   */
  @JsonProperty("expiresAt")
  public String expiresAt() {
    return expiresAt;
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
