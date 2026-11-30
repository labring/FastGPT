package cn.fastgpt.sdk;

import cn.fastgpt.sdk.services.AppsService;
import cn.fastgpt.sdk.services.ChatService;
import cn.fastgpt.sdk.services.DatasetsService;
import cn.fastgpt.sdk.services.ModelsService;
import cn.fastgpt.sdk.transport.FastGPTTransport;
import java.net.http.HttpClient;
import java.time.Duration;
import java.util.Map;
import java.util.Objects;
import java.util.function.Consumer;
import java.util.function.Supplier;
import org.slf4j.Logger;

/**
 * Synchronous entry point for the official FastGPT Java SDK.
 *
 * <pre>{@code
 * try (FastGPTClient client = FastGPTClient.builder()
 *     .apiKey(System.getenv("FASTGPT_API_KEY"))
 *     .build()) {
 *   var res = client.chat().completionsV2(params);
 * }
 * }</pre>
 */
public final class FastGPTClient implements AutoCloseable {
  private final FastGPTClientOptions options;
  private final FastGPTTransport transport;
  private final AppsService apps;
  private final ChatService chat;
  private final DatasetsService datasets;
  private final ModelsService models;

  private FastGPTClient(FastGPTClientOptions options) {
    this.options = options == null ? FastGPTClientOptions.builder().build() : options;
    this.transport = new FastGPTTransport(this.options);
    this.apps = new AppsService(this.transport);
    this.chat = new ChatService(this.transport);
    this.datasets = new DatasetsService(this.transport);
    this.models = new ModelsService(this.transport);
  }

  public static FastGPTClient create() {
    return create(FastGPTClientOptions.builder().build());
  }

  public static FastGPTClient create(FastGPTClientOptions options) {
    return new FastGPTClient(options);
  }

  public static Builder builder() {
    return new Builder();
  }

  public AppsService apps() {
    return apps;
  }

  public ChatService chat() {
    return chat;
  }

  public DatasetsService datasets() {
    return datasets;
  }

  public ModelsService models() {
    return models;
  }

  public FastGPTClientOptions options() {
    return options;
  }

  /** Creates a new {@link FastGPTClient} with customized options cloned from this instance. */
  public FastGPTClient withOptions(Consumer<FastGPTClientOptions.Builder> mutator) {
    Objects.requireNonNull(mutator, "mutator must not be null");
    FastGPTClientOptions.Builder builder = options.toBuilder();
    mutator.accept(builder);
    return new FastGPTClient(builder.build());
  }

  /** Creates an asynchronous client configured with the same {@link FastGPTClientOptions}. */
  public FastGPTAsyncClient async() {
    return FastGPTAsyncClient.create(options);
  }

  @Override
  public void close() {
    transport.close();
  }

  /** Fluent builder for constructing a {@link FastGPTClient}. */
  public static final class Builder {
    private final FastGPTClientOptions.Builder delegate = FastGPTClientOptions.builder();

    private Builder() {}

    public Builder baseUrl(String baseUrl) {
      delegate.baseUrl(baseUrl);
      return this;
    }

    public Builder apiKey(String apiKey) {
      delegate.apiKey(apiKey);
      return this;
    }

    public Builder apiKeyProvider(Supplier<String> apiKeyProvider) {
      delegate.apiKeyProvider(apiKeyProvider);
      return this;
    }

    public Builder defaultAppId(String defaultAppId) {
      delegate.defaultAppId(defaultAppId);
      return this;
    }

    public Builder identity(Identity identity) {
      delegate.identity(identity);
      return this;
    }

    public Builder timeout(Duration timeout) {
      delegate.timeout(timeout);
      return this;
    }

    public Builder maxRetries(int maxRetries) {
      delegate.maxRetries(maxRetries);
      return this;
    }

    public Builder defaultHeader(String name, String value) {
      delegate.defaultHeader(name, value);
      return this;
    }

    public Builder defaultHeaders(Map<String, String> headers) {
      delegate.defaultHeaders(headers);
      return this;
    }

    public Builder httpClient(HttpClient httpClient) {
      delegate.httpClient(httpClient);
      return this;
    }

    public Builder hooks(FastGPTHooks hooks) {
      delegate.hooks(hooks);
      return this;
    }

    public Builder logger(Logger logger) {
      delegate.logger(logger);
      return this;
    }

    public FastGPTClient build() {
      return new FastGPTClient(delegate.build());
    }
  }
}
