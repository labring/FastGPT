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
 * DatasetsCollectionsBatchDownloadParams represents request parameters for {@code datasets.collections.batchDownload} (GET /core/dataset/collection/batchDownload).
 */
public final class DatasetsCollectionsBatchDownloadParams {
  @JsonProperty("ticket")
  private final String ticket;

  private DatasetsCollectionsBatchDownloadParams(Builder builder) {
    this.ticket = Objects.requireNonNull(builder.ticket, "ticket must not be null");
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.ticket = this.ticket;
    return b;
  }

  /**
   * 申请下载接口返回的短效一次性凭证
   */
  @JsonProperty("ticket")
  public String ticket() {
    return ticket;
  }

  public static final class Builder {
    private String ticket;

    private Builder() {}

    /**
     * 申请下载接口返回的短效一次性凭证
     */
    public Builder ticket(String value) {
      this.ticket = value;
      return this;
    }

    public DatasetsCollectionsBatchDownloadParams build() {
      return new DatasetsCollectionsBatchDownloadParams(this);
    }
  }
}
