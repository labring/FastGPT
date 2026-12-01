package cn.fastgpt.sdk;

import java.net.http.HttpHeaders;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Sanitized HTTP response metadata captured alongside an SDK call or {@link BinaryStream}/{@code ChatStream}.
 */
public final class RawResponse {
  private final int statusCode;
  private final Map<String, List<String>> headers;
  private final String requestId;
  private final String url;

  public RawResponse(int statusCode, HttpHeaders headers, String requestId, String url) {
    this.statusCode = statusCode;
    Map<String, List<String>> copy = new LinkedHashMap<>();
    if (headers != null) {
      headers.map().forEach((k, v) -> copy.put(k, List.copyOf(v)));
    }
    this.headers = Collections.unmodifiableMap(copy);
    this.requestId = requestId == null ? "" : requestId;
    this.url = url == null ? "" : url;
  }

  public int statusCode() {
    return statusCode;
  }

  public Map<String, List<String>> headers() {
    return headers;
  }

  /** Returns the first header value for {@code name} (case-insensitive), or {@code null}. */
  public String firstHeader(String name) {
    if (name == null) {
      return null;
    }
    for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
      if (entry.getKey().equalsIgnoreCase(name) && !entry.getValue().isEmpty()) {
        return entry.getValue().get(0);
      }
    }
    return null;
  }

  public String requestId() {
    return requestId;
  }

  public String url() {
    return url;
  }
}
