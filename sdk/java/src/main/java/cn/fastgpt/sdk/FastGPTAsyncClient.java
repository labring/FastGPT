package cn.fastgpt.sdk;

import cn.fastgpt.sdk.services.AsyncAppsService;
import cn.fastgpt.sdk.services.AsyncChatService;
import cn.fastgpt.sdk.services.AsyncDatasetsService;
import cn.fastgpt.sdk.services.AsyncModelsService;
import cn.fastgpt.sdk.transport.FastGPTTransport;
import java.net.http.HttpClient;
import java.time.Duration;
import java.util.Map;
import java.util.Objects;
import java.util.function.Consumer;
import java.util.function.Supplier;
import org.slf4j.Logger;

/**
 * Asynchronous entry point for the official FastGPT Java SDK returning {@link java.util.concurrent.CompletableFuture}.
 */
public final class FastGPTAsyncClient implements AutoCloseable {
  private final FastGPTClientOptions options;
  private final FastGPTTransport transport;
  private final AsyncAppsService apps;
  private final AsyncChatService chat;
  private final AsyncDatasetsService datasets;
  private final AsyncModelsService models;

  private FastGPTAsyncClient(FastGPTClientOptions options) {
    this.options = options == null ? FastGPTClientOptions.builder().build() : options;
    this.transport = new FastGPTTransport(this.options);
    this.apps = new AsyncAppsService(this.transport);
    this.chat = new AsyncChatService(this.transport);
    this.datasets = new AsyncDatasetsService(this.transport);
    this.models = new AsyncModelsService(this.transport);
  }

  public static FastGPTAsyncClient create() {
    return create(FastGPTClientOptions.builder().build());
  }

  public static FastGPTAsyncClient create(FastGPTClientOptions options) {
    return new FastGPTAsyncClient(options);
  }

  public static Builder builder() {
    return new Builder();
  }

  public AsyncAppsService apps() {
    return apps;
  }

  public AsyncChatService chat() {
    return chat;
  }

  public AsyncDatasetsService datasets() {
    return datasets;
  }

  public AsyncModelsService models() {
    return models;
  }

  public FastGPTClientOptions options() {
    return options;
  }

  /** Creates a new {@link FastGPTAsyncClient} with customized options cloned from this instance. */
  public FastGPTAsyncClient withOptions(Consumer<FastGPTClientOptions.Builder> mutator) {
    Objects.requireNonNull(mutator, "mutator must not be null");
    FastGPTClientOptions.Builder builder = options.toBuilder();
    mutator.accept(builder);
    return new FastGPTAsyncClient(builder.build());
  }

  /** Creates a synchronous client configured with the same {@link FastGPTClientOptions}. */
  public FastGPTClient sync() {
    return FastGPTClient.create(options);
  }

  @Override
  public void close() {
    transport.close();
  }

  /** Fluent builder for constructing a {@link FastGPTAsyncClient}. */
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

    public FastGPTAsyncClient build() {
      return new FastGPTAsyncClient(delegate.build());
    }
  }
}
