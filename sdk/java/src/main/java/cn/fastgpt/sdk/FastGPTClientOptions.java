package cn.fastgpt.sdk;

import java.net.http.HttpClient;
import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.Supplier;
import org.slf4j.Logger;

/**
 * Immutable configuration for {@link FastGPTClient} and {@link FastGPTAsyncClient}.
 */
public final class FastGPTClientOptions {
  public static final String DEFAULT_BASE_URL = "https://cloud.fastgpt.cn";
  public static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(60);
  public static final int DEFAULT_MAX_RETRIES = 2;

  private final String baseUrl;
  private final String apiKey;
  private final Supplier<String> apiKeyProvider;
  private final String defaultAppId;
  private final Identity identity;
  private final Duration timeout;
  private final int maxRetries;
  private final Map<String, String> defaultHeaders;
  private final HttpClient httpClient;
  private final FastGPTHooks hooks;
  private final Logger logger;

  private FastGPTClientOptions(Builder builder) {
    this.baseUrl = builder.baseUrl;
    this.apiKey = builder.apiKey;
    this.apiKeyProvider = builder.apiKeyProvider;
    this.defaultAppId = builder.defaultAppId;
    this.identity = builder.identity;
    this.timeout = builder.timeout;
    this.maxRetries = builder.maxRetries;
    this.defaultHeaders = Collections.unmodifiableMap(new LinkedHashMap<>(builder.defaultHeaders));
    this.httpClient = builder.httpClient;
    this.hooks = builder.hooks != null ? builder.hooks : FastGPTHooks.empty();
    this.logger = builder.logger;
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
    b.baseUrl = this.baseUrl;
    b.apiKey = this.apiKey;
    b.apiKeyProvider = this.apiKeyProvider;
    b.defaultAppId = this.defaultAppId;
    b.identity = this.identity;
    b.timeout = this.timeout;
    b.maxRetries = this.maxRetries;
    b.defaultHeaders.putAll(this.defaultHeaders);
    b.httpClient = this.httpClient;
    b.hooks = this.hooks;
    b.logger = this.logger;
    return b;
  }

  public String baseUrl() {
    return baseUrl;
  }

  public String apiKey() {
    return apiKey;
  }

  public Supplier<String> apiKeyProvider() {
    return apiKeyProvider;
  }

  public String defaultAppId() {
    return defaultAppId;
  }

  public Identity identity() {
    return identity;
  }

  public Duration timeout() {
    return timeout;
  }

  public int maxRetries() {
    return maxRetries;
  }

  public Map<String, String> defaultHeaders() {
    return defaultHeaders;
  }

  public HttpClient httpClient() {
    return httpClient;
  }

  public FastGPTHooks hooks() {
    return hooks;
  }

  public Logger logger() {
    return logger;
  }

  /** Fluent builder for {@link FastGPTClientOptions}. */
  public static final class Builder {
    private String baseUrl;
    private String apiKey;
    private Supplier<String> apiKeyProvider;
    private String defaultAppId;
    private Identity identity;
    private Duration timeout = DEFAULT_TIMEOUT;
    private int maxRetries = DEFAULT_MAX_RETRIES;
    private final Map<String, String> defaultHeaders = new LinkedHashMap<>();
    private HttpClient httpClient;
    private FastGPTHooks hooks = FastGPTHooks.empty();
    private Logger logger;

    public Builder baseUrl(String baseUrl) {
      this.baseUrl = baseUrl;
      return this;
    }

    public Builder apiKey(String apiKey) {
      this.apiKey = apiKey;
      this.apiKeyProvider = null;
      return this;
    }

    public Builder apiKeyProvider(Supplier<String> apiKeyProvider) {
      this.apiKeyProvider = apiKeyProvider;
      this.apiKey = null;
      return this;
    }

    public Builder defaultAppId(String defaultAppId) {
      this.defaultAppId = defaultAppId;
      return this;
    }

    public Builder identity(Identity identity) {
      this.identity = identity;
      return this;
    }

    /**
     * Sets default timeout (full-attempt for non-streaming JSON calls; handshake-only for SSE and binary downloads).
     * Pass {@link Duration#ZERO} or negative duration to disable SDK timeout enforcement.
     */
    public Builder timeout(Duration timeout) {
      this.timeout = timeout != null ? timeout : DEFAULT_TIMEOUT;
      return this;
    }

    public Builder maxRetries(int maxRetries) {
      this.maxRetries = Math.max(0, maxRetries);
      return this;
    }

    public Builder defaultHeader(String name, String value) {
      if (name != null && !name.isBlank() && value != null) {
        this.defaultHeaders.put(name, value);
      }
      return this;
    }

    public Builder defaultHeaders(Map<String, String> headers) {
      if (headers != null) {
        headers.forEach(this::defaultHeader);
      }
      return this;
    }

    public Builder httpClient(HttpClient httpClient) {
      this.httpClient = httpClient;
      return this;
    }

    public Builder hooks(FastGPTHooks hooks) {
      this.hooks = hooks != null ? hooks : FastGPTHooks.empty();
      return this;
    }

    public Builder logger(Logger logger) {
      this.logger = logger;
      return this;
    }

    public FastGPTClientOptions build() {
      return new FastGPTClientOptions(this);
    }
  }
}
