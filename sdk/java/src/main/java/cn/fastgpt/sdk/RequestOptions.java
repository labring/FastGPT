package cn.fastgpt.sdk;

import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.Consumer;

/**
 * Per-call overrides for headers, timeout, retries, credentials, appId, identity, or raw response capture.
 */
public final class RequestOptions {
  private static final RequestOptions NONE = new Builder().build();

  private final Map<String, String> headers;
  private final Duration timeout;
  private final Integer maxRetries;
  private final String apiKey;
  private final String appId;
  private final Identity identity;
  private final Consumer<RawResponse> rawResponseConsumer;

  private RequestOptions(Builder builder) {
    this.headers = Collections.unmodifiableMap(new LinkedHashMap<>(builder.headers));
    this.timeout = builder.timeout;
    this.maxRetries = builder.maxRetries;
    this.apiKey = builder.apiKey;
    this.appId = builder.appId;
    this.identity = builder.identity;
    this.rawResponseConsumer = builder.rawResponseConsumer;
  }

  public static RequestOptions none() {
    return NONE;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Map<String, String> headers() {
    return headers;
  }

  public Duration timeout() {
    return timeout;
  }

  public Integer maxRetries() {
    return maxRetries;
  }

  public String apiKey() {
    return apiKey;
  }

  public String appId() {
    return appId;
  }

  public Identity identity() {
    return identity;
  }

  public Consumer<RawResponse> rawResponseConsumer() {
    return rawResponseConsumer;
  }

  /** Fluent builder for {@link RequestOptions}. */
  public static final class Builder {
    private final Map<String, String> headers = new LinkedHashMap<>();
    private Duration timeout;
    private Integer maxRetries;
    private String apiKey;
    private String appId;
    private Identity identity;
    private Consumer<RawResponse> rawResponseConsumer;

    public Builder header(String name, String value) {
      if (name != null && !name.isBlank() && value != null) {
        this.headers.put(name, value);
      }
      return this;
    }

    public Builder headers(Map<String, String> headers) {
      if (headers != null) {
        headers.forEach(this::header);
      }
      return this;
    }

    public Builder timeout(Duration timeout) {
      this.timeout = timeout;
      return this;
    }

    public Builder maxRetries(int maxRetries) {
      this.maxRetries = Math.max(0, maxRetries);
      return this;
    }

    public Builder apiKey(String apiKey) {
      this.apiKey = apiKey;
      return this;
    }

    public Builder appId(String appId) {
      this.appId = appId;
      return this;
    }

    public Builder identity(Identity identity) {
      this.identity = identity;
      return this;
    }

    public Builder onRawResponse(Consumer<RawResponse> consumer) {
      this.rawResponseConsumer = consumer;
      return this;
    }

    public RequestOptions build() {
      return new RequestOptions(this);
    }
  }
}
