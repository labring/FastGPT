package cn.fastgpt.sdk;

import cn.fastgpt.sdk.errors.FastGPTException;
import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

/**
 * Observability callbacks invoked around outbound HTTP requests, responses, and failures.
 * All URLs, headers, and errors delivered to hooks have secrets automatically redacted.
 */
public final class FastGPTHooks {
  private static final FastGPTHooks EMPTY = new Builder().build();

  private final Consumer<RequestHookContext> onRequest;
  private final Consumer<ResponseHookContext> onResponse;
  private final Consumer<ErrorHookContext> onError;

  private FastGPTHooks(Builder builder) {
    this.onRequest = builder.onRequest;
    this.onResponse = builder.onResponse;
    this.onError = builder.onError;
  }

  public static FastGPTHooks empty() {
    return EMPTY;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Consumer<RequestHookContext> onRequest() {
    return onRequest;
  }

  public Consumer<ResponseHookContext> onResponse() {
    return onResponse;
  }

  public Consumer<ErrorHookContext> onError() {
    return onError;
  }

  /** Sanitized metadata for an outbound HTTP attempt. */
  public static final class RequestHookContext {
    private final String operationId;
    private final String method;
    private final String url;
    private final Map<String, List<String>> headers;
    private final int attempt;

    public RequestHookContext(
        String operationId,
        String method,
        String url,
        Map<String, List<String>> headers,
        int attempt) {
      this.operationId = operationId;
      this.method = method;
      this.url = url;
      Map<String, List<String>> copy = new LinkedHashMap<>();
      if (headers != null) {
        headers.forEach((k, v) -> copy.put(k, List.copyOf(v)));
      }
      this.headers = Collections.unmodifiableMap(copy);
      this.attempt = attempt;
    }

    public String operationId() {
      return operationId;
    }

    public String method() {
      return method;
    }

    public String url() {
      return url;
    }

    public Map<String, List<String>> headers() {
      return headers;
    }

    public int attempt() {
      return attempt;
    }
  }

  /** Sanitized metadata for a completed HTTP attempt. */
  public static final class ResponseHookContext {
    private final String operationId;
    private final String method;
    private final String url;
    private final int statusCode;
    private final String requestId;
    private final Duration duration;
    private final int attempt;

    public ResponseHookContext(
        String operationId,
        String method,
        String url,
        int statusCode,
        String requestId,
        Duration duration,
        int attempt) {
      this.operationId = operationId;
      this.method = method;
      this.url = url;
      this.statusCode = statusCode;
      this.requestId = requestId == null ? "" : requestId;
      this.duration = duration;
      this.attempt = attempt;
    }

    public String operationId() {
      return operationId;
    }

    public String method() {
      return method;
    }

    public String url() {
      return url;
    }

    public int statusCode() {
      return statusCode;
    }

    public String requestId() {
      return requestId;
    }

    public Duration duration() {
      return duration;
    }

    public int attempt() {
      return attempt;
    }
  }

  /** Sanitized metadata for a failed SDK operation. */
  public static final class ErrorHookContext {
    private final String operationId;
    private final String url;
    private final FastGPTException error;
    private final Duration duration;
    private final int attempt;

    public ErrorHookContext(
        String operationId, String url, FastGPTException error, Duration duration, int attempt) {
      this.operationId = operationId;
      this.url = url;
      this.error = error;
      this.duration = duration;
      this.attempt = attempt;
    }

    public String operationId() {
      return operationId;
    }

    public String url() {
      return url;
    }

    public FastGPTException error() {
      return error;
    }

    public Duration duration() {
      return duration;
    }

    public int attempt() {
      return attempt;
    }
  }

  /** Fluent builder for {@link FastGPTHooks}. */
  public static final class Builder {
    private Consumer<RequestHookContext> onRequest;
    private Consumer<ResponseHookContext> onResponse;
    private Consumer<ErrorHookContext> onError;

    public Builder onRequest(Consumer<RequestHookContext> onRequest) {
      this.onRequest = onRequest;
      return this;
    }

    public Builder onResponse(Consumer<ResponseHookContext> onResponse) {
      this.onResponse = onResponse;
      return this;
    }

    public Builder onError(Consumer<ErrorHookContext> onError) {
      this.onError = onError;
      return this;
    }

    public FastGPTHooks build() {
      return new FastGPTHooks(this);
    }
  }
}
