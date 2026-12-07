package cn.fastgpt.sdk.generated.resources;

import cn.fastgpt.sdk.BinaryStream;
import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.*;
import cn.fastgpt.sdk.sse.ChatStream;
import cn.fastgpt.sdk.transport.FastGPTTransport;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/** Generated synchronous resource client for {@code apps}. */
public class AppsResource {
  protected final FastGPTTransport transport;
  private final AppsLogsResource logs;

  public AppsResource(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
    this.logs = new AppsLogsResource(transport);
  }

  public AppsLogsResource logs() {
    return logs;
  }


}
