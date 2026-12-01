package cn.fastgpt.sdk.transport;

import cn.fastgpt.sdk.AuthProxy;
import cn.fastgpt.sdk.BinaryStream;
import cn.fastgpt.sdk.FastGPTClientOptions;
import cn.fastgpt.sdk.FastGPTHooks;
import cn.fastgpt.sdk.FastGPTVersion;
import cn.fastgpt.sdk.Identity;
import cn.fastgpt.sdk.RawResponse;
import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.errors.ErrorMapper;
import cn.fastgpt.sdk.errors.FastGPTAbortedException;
import cn.fastgpt.sdk.errors.FastGPTAuthException;
import cn.fastgpt.sdk.errors.FastGPTBadRequestException;
import cn.fastgpt.sdk.errors.FastGPTException;
import cn.fastgpt.sdk.errors.FastGPTNetworkException;
import cn.fastgpt.sdk.errors.FastGPTTimeoutException;
import cn.fastgpt.sdk.errors.SecretRedactor;
import cn.fastgpt.sdk.sse.ChatStream;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Type;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.IntConsumer;
import java.util.function.Supplier;

/**
 * Core HTTP transport handling auth, context injection, retries, redirects, error mapping,
 * streaming multipart encoding, binary downloads, SSE streams, and async cancellation.
 */
public final class FastGPTTransport implements AutoCloseable {
  private static final String PUBLIC_MODEL_LIST_PATH = "/core/ai/model/list";
  private static final Set<Integer> RETRYABLE_HTTP_STATUS = Set.of(408, 429, 502, 503, 504);
  private static final long INITIAL_RETRY_BACKOFF_MS = 300L;
  private static final long MAX_RETRY_BACKOFF_MS = 5_000L;
  private static final long MAX_RETRY_AFTER_MS = 30_000L;

  private final FastGPTClientOptions options;
  private final String normalizedBaseUrl;
  private final HttpClient httpClient;
  private final ExecutorService asyncExecutor;
  private final ScheduledExecutorService timeoutScheduler;

  public FastGPTTransport(FastGPTClientOptions options) {
    this.options = options == null ? FastGPTClientOptions.builder().build() : options;
    this.normalizedBaseUrl = normalizeApiBaseUrl(this.options.baseUrl());
    this.asyncExecutor =
        Executors.newCachedThreadPool(
            runnable -> {
              Thread t = new Thread(runnable, "fastgpt-sdk-async");
              t.setDaemon(true);
              return t;
            });
    this.timeoutScheduler =
        Executors.newSingleThreadScheduledExecutor(
            runnable -> {
              Thread t = new Thread(runnable, "fastgpt-sdk-timeout");
              t.setDaemon(true);
              return t;
            });
    HttpClient custom = this.options.httpClient();
    if (custom != null) {
      this.httpClient = custom;
    } else {
      HttpClient.Builder clientBuilder =
          HttpClient.newBuilder()
              .followRedirects(HttpClient.Redirect.NEVER)
              .executor(this.asyncExecutor);
      if (this.options.timeout() != null
          && !this.options.timeout().isZero()
          && !this.options.timeout().isNegative()) {
        clientBuilder.connectTimeout(this.options.timeout());
      }
      this.httpClient = clientBuilder.build();
    }
  }

  public FastGPTClientOptions options() {
    return options;
  }

  public String baseUrl() {
    return normalizedBaseUrl;
  }

  @Override
  public void close() {
    asyncExecutor.shutdown();
    timeoutScheduler.shutdownNow();
  }

  public <T> T executeJson(
      OperationSpec spec, Object input, Class<T> responseType, RequestOptions requestOptions) {
    return executeJson(spec, input, Map.of(), (Type) responseType, requestOptions);
  }

  public <T> T executeJson(
      OperationSpec spec, Object input, Type responseType, RequestOptions requestOptions) {
    return executeJson(spec, input, Map.of(), responseType, requestOptions);
  }

  public <T> T executeJson(
      OperationSpec spec,
      Object input,
      Map<String, Object> fixedFields,
      Class<T> responseType,
      RequestOptions requestOptions) {
    return executeJson(spec, input, fixedFields, (Type) responseType, requestOptions);
  }

  public <T> T executeJson(
      OperationSpec spec,
      Object input,
      Map<String, Object> fixedFields,
      Type responseType,
      RequestOptions requestOptions) {
    return executeJsonInternal(spec, input, fixedFields, responseType, requestOptions, null);
  }

  private <T> T executeJsonInternal(
      OperationSpec spec,
      Object input,
      Map<String, Object> fixedFields,
      Type responseType,
      RequestOptions requestOptions,
      RequestCancelToken cancelToken) {
    RequestOptions reqOpts = requestOptions == null ? RequestOptions.none() : requestOptions;
    long startedNanos = System.nanoTime();
    SecretScope secrets = createInitialSecrets(reqOpts);
    String url = normalizedBaseUrl + normalizeRoutePath(spec.path());
    final int[] lastAttempt = {0};

    try {
      ensureNotCanceled(cancelToken, url, secrets.snapshot());
      PreparedRequest prepared =
          prepareRequest(
              spec,
              input,
              fixedFields == null ? Map.of() : fixedFields,
              reqOpts,
              "application/json");
      url = prepared.url();
      secrets.addFromHeaders(prepared.headers());

      AttemptResult attempt =
          executeWithRetry(
              spec,
              prepared,
              reqOpts,
              secrets,
              false,
              false,
              cancelToken,
              a -> lastAttempt[0] = a);
      lastAttempt[0] = attempt.attempt();
      ensureNotCanceled(cancelToken, attempt.raw().url(), secrets.snapshot());
      captureRawResponse(reqOpts, attempt.raw());
      byte[] bodyBytes = attempt.bufferedBodyBytes();
      if (bodyBytes == null) {
        bodyBytes =
            readAllWithDeadline(
                attempt.body(),
                attempt.deadlineNanos(),
                cancelToken,
                attempt.timeout(),
                attempt.raw().requestId(),
                attempt.raw().url(),
                secrets.snapshot());
      } else {
        closeQuietly(attempt.body());
      }
      ensureNotCanceled(cancelToken, attempt.raw().url(), secrets.snapshot());
      return unwrapJsonResponse(spec, attempt.raw(), bodyBytes, responseType, secrets.snapshot());
    } catch (FastGPTException ex) {
      reportErrorHook(spec, url, startedNanos, lastAttempt[0], ex, secrets.snapshot());
      throw ex;
    } catch (Throwable ex) {
      FastGPTException mapped =
          new FastGPTNetworkException(
              SecretRedactor.redact("Request failed: " + ex.getMessage(), secrets.snapshot()),
              0,
              0,
              "NETWORK_ERROR",
              "",
              url,
              null,
              ex,
              secrets.snapshot());
      reportErrorHook(spec, url, startedNanos, lastAttempt[0], mapped, secrets.snapshot());
      throw mapped;
    }
  }

  public <T> CompletableFuture<T> executeJsonAsync(
      OperationSpec spec, Object input, Class<T> responseType, RequestOptions requestOptions) {
    return executeAsyncInternal(
        cancel -> executeJsonInternal(spec, input, Map.of(), responseType, requestOptions, cancel),
        null);
  }

  public <T> CompletableFuture<T> executeJsonAsync(
      OperationSpec spec,
      Object input,
      Map<String, Object> fixedFields,
      Class<T> responseType,
      RequestOptions requestOptions) {
    return executeAsyncInternal(
        cancel ->
            executeJsonInternal(spec, input, fixedFields, responseType, requestOptions, cancel),
        null);
  }

  public <T> CompletableFuture<T> executeJsonAsync(
      OperationSpec spec, Object input, Type responseType, RequestOptions requestOptions) {
    return executeAsyncInternal(
        cancel -> executeJsonInternal(spec, input, Map.of(), responseType, requestOptions, cancel),
        null);
  }

  public <T> CompletableFuture<T> executeJsonAsync(
      OperationSpec spec,
      Object input,
      Map<String, Object> fixedFields,
      Type responseType,
      RequestOptions requestOptions) {
    return executeAsyncInternal(
        cancel ->
            executeJsonInternal(spec, input, fixedFields, responseType, requestOptions, cancel),
        null);
  }

  public JsonNode executeRawJson(
      OperationSpec spec, Object input, RequestOptions requestOptions) {
    return executeJson(spec, input, JsonNode.class, requestOptions);
  }

  public CompletableFuture<JsonNode> executeRawJsonAsync(
      OperationSpec spec, Object input, RequestOptions requestOptions) {
    return executeJsonAsync(spec, input, JsonNode.class, requestOptions);
  }

  public void executeVoid(OperationSpec spec, Object input, RequestOptions requestOptions) {
    executeVoidInternal(spec, input, requestOptions, null);
  }

  private void executeVoidInternal(
      OperationSpec spec,
      Object input,
      RequestOptions requestOptions,
      RequestCancelToken cancelToken) {
    RequestOptions reqOpts = requestOptions == null ? RequestOptions.none() : requestOptions;
    long startedNanos = System.nanoTime();
    SecretScope secrets = createInitialSecrets(reqOpts);
    String url = normalizedBaseUrl + normalizeRoutePath(spec.path());
    final int[] lastAttempt = {0};

    try {
      ensureNotCanceled(cancelToken, url, secrets.snapshot());
      PreparedRequest prepared = prepareRequest(spec, input, Map.of(), reqOpts, "application/json");
      url = prepared.url();
      secrets.addFromHeaders(prepared.headers());

      AttemptResult attempt =
          executeWithRetry(
              spec, prepared, reqOpts, secrets, false, false, cancelToken, a -> lastAttempt[0] = a);
      lastAttempt[0] = attempt.attempt();
      ensureNotCanceled(cancelToken, attempt.raw().url(), secrets.snapshot());
      captureRawResponse(reqOpts, attempt.raw());
      byte[] bodyBytes = attempt.bufferedBodyBytes();
      if (bodyBytes == null) {
        bodyBytes =
            readAllWithDeadline(
                attempt.body(),
                attempt.deadlineNanos(),
                cancelToken,
                attempt.timeout(),
                attempt.raw().requestId(),
                attempt.raw().url(),
                secrets.snapshot());
      } else {
        closeQuietly(attempt.body());
      }
      ensureNotCanceled(cancelToken, attempt.raw().url(), secrets.snapshot());
      unwrapJsonResponse(spec, attempt.raw(), bodyBytes, Void.class, secrets.snapshot());
    } catch (FastGPTException ex) {
      reportErrorHook(spec, url, startedNanos, lastAttempt[0], ex, secrets.snapshot());
      throw ex;
    } catch (Throwable ex) {
      FastGPTException mapped =
          new FastGPTNetworkException(
              SecretRedactor.redact("Request failed: " + ex.getMessage(), secrets.snapshot()),
              0,
              0,
              "NETWORK_ERROR",
              "",
              url,
              null,
              ex,
              secrets.snapshot());
      reportErrorHook(spec, url, startedNanos, lastAttempt[0], mapped, secrets.snapshot());
      throw mapped;
    }
  }

  public CompletableFuture<Void> executeVoidAsync(
      OperationSpec spec, Object input, RequestOptions requestOptions) {
    return executeAsyncInternal(
        cancel -> {
          executeVoidInternal(spec, input, requestOptions, cancel);
          return null;
        },
        null);
  }

  public BinaryStream executeBinary(
      OperationSpec spec, Object input, RequestOptions requestOptions) {
    return executeBinaryInternal(spec, input, requestOptions, null);
  }

  private BinaryStream executeBinaryInternal(
      OperationSpec spec,
      Object input,
      RequestOptions requestOptions,
      RequestCancelToken cancelToken) {
    RequestOptions reqOpts = requestOptions == null ? RequestOptions.none() : requestOptions;
    long startedNanos = System.nanoTime();
    SecretScope secrets = createInitialSecrets(reqOpts);
    String url = normalizedBaseUrl + normalizeRoutePath(spec.path());
    final int[] lastAttempt = {0};

    try {
      ensureNotCanceled(cancelToken, url, secrets.snapshot());
      PreparedRequest prepared = prepareRequest(spec, input, Map.of(), reqOpts, "*/*");
      url = prepared.url();
      secrets.addFromHeaders(prepared.headers());

      AttemptResult attempt =
          executeWithRetry(
              spec, prepared, reqOpts, secrets, true, false, cancelToken, a -> lastAttempt[0] = a);
      lastAttempt[0] = attempt.attempt();
      boolean handedOff = false;
      try {
        ensureNotCanceled(cancelToken, attempt.raw().url(), secrets.snapshot());

        String ctHeader = attempt.raw().firstHeader("Content-Type");
        String cdHeader = attempt.raw().firstHeader("Content-Disposition");
        boolean isJsonWithoutAttachment =
            ctHeader != null
                && ctHeader.toLowerCase(Locale.ROOT).contains("application/json")
                && (cdHeader == null
                    || !cdHeader.toLowerCase(Locale.ROOT).contains("attachment"));

        InputStream finalBody = attempt.body();
        if (isJsonWithoutAttachment) {
          byte[] jsonBytes =
              readAllWithDeadline(
                  attempt.body(),
                  attempt.deadlineNanos(),
                  cancelToken,
                  attempt.timeout(),
                  attempt.raw().requestId(),
                  attempt.raw().url(),
                  secrets.snapshot());
          String trimmed = new String(jsonBytes, StandardCharsets.UTF_8).trim();
          if (trimmed.startsWith("{")) {
            try {
              JsonNode root = JsonCodec.readTree(trimmed);
              JsonNode codeNode = root.get("code");
              if (codeNode != null && codeNode.isNumber() && codeNode.asInt() != 200) {
                int code = codeNode.asInt();
                String statusText = root.path("statusText").asText("");
                String message =
                    nonEmpty(
                        root.path("message").asText(""),
                        nonEmpty(statusText, "FastGPT API error (code " + code + ")"));
                JsonNode data =
                    root.has("data") && !root.get("data").isNull() ? root.get("data") : null;
                throw ErrorMapper.mapApiError(
                    message,
                    attempt.raw().statusCode(),
                    code,
                    statusText,
                    attempt.raw().requestId(),
                    attempt.raw().url(),
                    data,
                    null,
                    secrets.snapshot());
              }
            } catch (IOException ignored) {
            }
          }
          finalBody = new ByteArrayInputStream(jsonBytes);
        }

        ensureNotCanceled(cancelToken, attempt.raw().url(), secrets.snapshot());
        attempt.clearReadTimeout().run();
        captureRawResponse(reqOpts, attempt.raw());

        String contentType =
            ctHeader != null && !ctHeader.isBlank() ? ctHeader : "application/octet-stream";
        long contentLength = parseContentLength(attempt.raw().firstHeader("Content-Length"));

        final String finalUrl = attempt.raw().url();
        final String finalReqId = attempt.raw().requestId();
        final int finalAttempt = lastAttempt[0];
        final List<String> secretSnap = secrets.snapshot();
        BinaryStream stream =
            new BinaryStream(
                finalBody,
                attempt.raw(),
                contentType,
                contentLength,
                err ->
                    new FastGPTNetworkException(
                        SecretRedactor.redact(
                            err.getMessage() == null ? "Binary stream read failed" : err.getMessage(),
                            secretSnap),
                        0,
                        0,
                        "NETWORK_ERROR",
                        finalReqId,
                        finalUrl,
                        null,
                        err,
                        secretSnap),
                mapped ->
                    reportErrorHook(
                        spec, finalUrl, startedNanos, finalAttempt, mapped, secretSnap));
        handedOff = true;
        return stream;
      } finally {
        if (!handedOff) {
          closeQuietly(attempt.body());
        }
      }
    } catch (FastGPTException ex) {
      reportErrorHook(spec, url, startedNanos, lastAttempt[0], ex, secrets.snapshot());
      throw ex;
    } catch (Throwable ex) {
      FastGPTException mapped =
          new FastGPTNetworkException(
              SecretRedactor.redact("Request failed: " + ex.getMessage(), secrets.snapshot()),
              0,
              0,
              "NETWORK_ERROR",
              "",
              url,
              null,
              ex,
              secrets.snapshot());
      reportErrorHook(spec, url, startedNanos, lastAttempt[0], mapped, secrets.snapshot());
      throw mapped;
    }
  }

  public CompletableFuture<BinaryStream> executeBinaryAsync(
      OperationSpec spec, Object input, RequestOptions requestOptions) {
    return executeAsyncInternal(
        cancel -> executeBinaryInternal(spec, input, requestOptions, cancel),
        BinaryStream::close);
  }

  public ChatStream executeSse(
      OperationSpec spec,
      Object input,
      Map<String, Object> fixedFields,
      RequestOptions requestOptions,
      boolean requireDone) {
    return executeSseInternal(spec, input, fixedFields, requestOptions, requireDone, null);
  }

  private ChatStream executeSseInternal(
      OperationSpec spec,
      Object input,
      Map<String, Object> fixedFields,
      RequestOptions requestOptions,
      boolean requireDone,
      RequestCancelToken cancelToken) {
    RequestOptions reqOpts = requestOptions == null ? RequestOptions.none() : requestOptions;
    long startedNanos = System.nanoTime();
    SecretScope secrets = createInitialSecrets(reqOpts);
    String url = normalizedBaseUrl + normalizeRoutePath(spec.path());
    final int[] lastAttempt = {0};

    try {
      ensureNotCanceled(cancelToken, url, secrets.snapshot());
      PreparedRequest prepared =
          prepareRequest(
              spec,
              input,
              fixedFields == null ? Map.of() : fixedFields,
              reqOpts,
              "text/event-stream");
      url = prepared.url();
      secrets.addFromHeaders(prepared.headers());

      AttemptResult attempt =
          executeWithRetry(
              spec, prepared, reqOpts, secrets, true, true, cancelToken, a -> lastAttempt[0] = a);
      lastAttempt[0] = attempt.attempt();
      boolean handedOff = false;
      try {
        ensureNotCanceled(cancelToken, attempt.raw().url(), secrets.snapshot());

        String ctHeader = attempt.raw().firstHeader("Content-Type");
        if (ctHeader != null && ctHeader.toLowerCase(Locale.ROOT).contains("application/json")) {
          byte[] jsonBytes =
              readAllWithDeadline(
                  attempt.body(),
                  attempt.deadlineNanos(),
                  cancelToken,
                  attempt.timeout(),
                  attempt.raw().requestId(),
                  attempt.raw().url(),
                  secrets.snapshot());
          String trimmed = new String(jsonBytes, StandardCharsets.UTF_8).trim();
          if (trimmed.startsWith("{")) {
            try {
              JsonNode root = JsonCodec.readTree(trimmed);
              JsonNode codeNode = root.get("code");
              if (codeNode != null && codeNode.isNumber() && codeNode.asInt() >= 400) {
                int code = codeNode.asInt();
                String statusText = root.path("statusText").asText("");
                String message =
                    nonEmpty(
                        root.path("message").asText(""),
                        nonEmpty(statusText, "FastGPT stream error (code " + code + ")"));
                JsonNode data =
                    root.has("data") && !root.get("data").isNull() ? root.get("data") : null;
                throw ErrorMapper.mapApiError(
                    message,
                    attempt.raw().statusCode(),
                    code,
                    statusText,
                    attempt.raw().requestId(),
                    attempt.raw().url(),
                    data,
                    null,
                    secrets.snapshot());
              }
            } catch (IOException ignored) {
            }
          }
          throw new FastGPTException(
              "Expected text/event-stream response for "
                  + spec.path()
                  + ", received "
                  + ctHeader,
              attempt.raw().statusCode(),
              0,
              "",
              attempt.raw().requestId(),
              attempt.raw().url(),
              null,
              null,
              secrets.snapshot());
        }

        ensureNotCanceled(cancelToken, attempt.raw().url(), secrets.snapshot());
        attempt.clearReadTimeout().run();
        captureRawResponse(reqOpts, attempt.raw());
        ChatStream stream =
            new ChatStream(attempt.body(), attempt.raw(), requireDone, secrets.snapshot(), null);
        handedOff = true;
        return stream;
      } finally {
        if (!handedOff) {
          closeQuietly(attempt.body());
        }
      }
    } catch (FastGPTException ex) {
      reportErrorHook(spec, url, startedNanos, lastAttempt[0], ex, secrets.snapshot());
      throw ex;
    } catch (Throwable ex) {
      FastGPTException mapped =
          new FastGPTNetworkException(
              SecretRedactor.redact("SSE request failed: " + ex.getMessage(), secrets.snapshot()),
              0,
              0,
              "NETWORK_ERROR",
              "",
              url,
              null,
              ex,
              secrets.snapshot());
      reportErrorHook(spec, url, startedNanos, lastAttempt[0], mapped, secrets.snapshot());
      throw mapped;
    }
  }

  public CompletableFuture<ChatStream> executeSseAsync(
      OperationSpec spec,
      Object input,
      Map<String, Object> fixedFields,
      RequestOptions requestOptions,
      boolean requireDone) {
    return executeAsyncInternal(
        cancel -> executeSseInternal(spec, input, fixedFields, requestOptions, requireDone, cancel),
        ChatStream::close);
  }

  private <T> CompletableFuture<T> executeAsyncInternal(
      Function<RequestCancelToken, T> task, Consumer<T> cleanupOnCancel) {
    RequestCancelToken cancelToken = new RequestCancelToken();
    CompletableFuture<T> result = new CompletableFuture<>();
    result.whenComplete(
        (val, err) -> {
          if (result.isCancelled()) {
            cancelToken.cancel();
          }
        });
    try {
      asyncExecutor.execute(
          () -> {
            try {
              T value = task.apply(cancelToken);
              if (cancelToken.isCanceled() || !result.complete(value)) {
                if (cleanupOnCancel != null && value != null) {
                  try {
                    cleanupOnCancel.accept(value);
                  } catch (Throwable ignored) {
                  }
                }
              }
            } catch (Throwable ex) {
              if (!result.completeExceptionally(ex)) {
                // Future was already canceled by caller.
              }
            }
          });
    } catch (Throwable ex) {
      result.completeExceptionally(ex);
    }
    return result;
  }

  private AttemptResult executeWithRetry(
      OperationSpec spec,
      PreparedRequest prepared,
      RequestOptions reqOpts,
      SecretScope secrets,
      boolean handshakeOnlyTimeout,
      boolean disableDefaultRetry,
      RequestCancelToken cancelToken,
      IntConsumer attemptTracker) {
    Map<String, List<String>> headers = new LinkedHashMap<>();
    for (Map.Entry<String, List<String>> e : prepared.headers().entrySet()) {
      headers.put(e.getKey(), new ArrayList<>(e.getValue()));
    }

    String explicitRequestAuth = firstHeaderIgnoreCase(reqOpts.headers(), "Authorization");
    String existingAuth = firstHeaderIgnoreCaseList(headers, "Authorization");
    if ((explicitRequestAuth == null || explicitRequestAuth.isBlank())
        && ((reqOpts.apiKey() != null && !reqOpts.apiKey().isBlank())
            || existingAuth == null
            || existingAuth.isBlank())) {
      String resolvedKey = resolveApiKey(reqOpts, prepared.url(), secrets.snapshot());
      if (resolvedKey != null && !resolvedKey.isBlank()) {
        secrets.add(resolvedKey);
        setSingleHeader(headers, "Authorization", formatBearer(resolvedKey));
      } else if ((existingAuth == null || existingAuth.isBlank())
          && !PUBLIC_MODEL_LIST_PATH.equals(normalizeRoutePath(spec.path()))) {
        throw new FastGPTAuthException(
            "Missing FastGPT API Key. Provide apiKey, apiKeyProvider, RequestOptions.apiKey, or FASTGPT_API_KEY env var.",
            401,
            0,
            "AUTH_MISSING",
            "",
            prepared.url(),
            null,
            null,
            secrets.snapshot());
      }
    }

    secrets.addFromHeaders(headers);
    List<String> extraSecrets = secrets.snapshot();
    Duration timeout = resolveTimeout(reqOpts);
    int maxRetries = resolveMaxRetries(spec, prepared, reqOpts, disableDefaultRetry);

    int attempt = 0;
    while (true) {
      attemptTracker.accept(attempt);
      ensureNotCanceled(cancelToken, prepared.url(), extraSecrets);
      if (Thread.currentThread().isInterrupted()) {
        throw new FastGPTAbortedException(
            "Request thread interrupted",
            0,
            0,
            "ABORTED",
            "",
            prepared.url(),
            null,
            null,
            extraSecrets);
      }

      long attemptStartNanos = System.nanoTime();
      long attemptDeadlineNanos = computeDeadlineNanos(timeout);
      notifyRequestHook(spec, prepared.url(), headers, attempt, extraSecrets);

      AttemptResponse resp;
      try {
        resp =
            sendRawAttempt(
                spec,
                prepared,
                headers,
                timeout,
                attemptDeadlineNanos,
                handshakeOnlyTimeout,
                cancelToken,
                extraSecrets);
      } catch (FastGPTAbortedException abortedEx) {
        throw abortedEx;
      } catch (FastGPTTimeoutException timeoutEx) {
        if (attempt < maxRetries) {
          sleepBackoff(computeBackoffMs(attempt, null), cancelToken, prepared.url(), extraSecrets);
          attempt++;
          continue;
        }
        throw timeoutEx;
      } catch (FastGPTException fastEx) {
        if (attempt < maxRetries && fastEx instanceof FastGPTNetworkException) {
          sleepBackoff(computeBackoffMs(attempt, null), cancelToken, prepared.url(), extraSecrets);
          attempt++;
          continue;
        }
        throw fastEx;
      } catch (HttpTimeoutException timeoutEx) {
        FastGPTTimeoutException tEx =
            new FastGPTTimeoutException(
                formatTimeoutMessage(timeout),
                0,
                0,
                "TIMEOUT",
                "",
                prepared.url(),
                null,
                timeoutEx,
                extraSecrets);
        if (attempt < maxRetries) {
          sleepBackoff(computeBackoffMs(attempt, null), cancelToken, prepared.url(), extraSecrets);
          attempt++;
          continue;
        }
        throw tEx;
      } catch (InterruptedException intEx) {
        Thread.currentThread().interrupt();
        throw new FastGPTAbortedException(
            "Request was interrupted", 0, 0, "ABORTED", "", prepared.url(), null, intEx, extraSecrets);
      } catch (IOException ioEx) {
        ensureNotCanceled(cancelToken, prepared.url(), extraSecrets);
        FastGPTNetworkException netEx =
            new FastGPTNetworkException(
                SecretRedactor.redact(
                    ioEx.getMessage() == null ? "Network request failed" : ioEx.getMessage(),
                    extraSecrets),
                0,
                0,
                "NETWORK_ERROR",
                "",
                prepared.url(),
                null,
                ioEx,
                extraSecrets);
        if (attempt < maxRetries) {
          sleepBackoff(computeBackoffMs(attempt, null), cancelToken, prepared.url(), extraSecrets);
          attempt++;
          continue;
        }
        throw netEx;
      }

      boolean handOffAttempt = false;
      try {
        RawResponse raw = resp.raw();
        long durationMs = (System.nanoTime() - attemptStartNanos) / 1_000_000L;
        notifyResponseHook(spec, raw, durationMs, attempt, extraSecrets);

        if (RETRYABLE_HTTP_STATUS.contains(raw.statusCode()) && attempt < maxRetries) {
          String retryAfter = raw.firstHeader("Retry-After");
          drainAndCloseQuietly(resp.body(), 4096);
          sleepBackoff(
              computeBackoffMs(attempt, retryAfter), cancelToken, prepared.url(), extraSecrets);
          attempt++;
          continue;
        }

        if (raw.statusCode() < 200 || raw.statusCode() >= 300) {
          byte[] errBody =
              resp.bufferedBodyBytes() != null
                  ? resp.bufferedBodyBytes()
                  : readAllWithDeadline(
                      resp.body(),
                      attemptDeadlineNanos,
                      cancelToken,
                      timeout,
                      raw.requestId(),
                      prepared.url(),
                      extraSecrets);
          throw buildHttpError(raw, errBody, extraSecrets);
        }

        handOffAttempt = true;
        return new AttemptResult(
            resp.body(),
            resp.bufferedBodyBytes(),
            raw,
            attempt,
            attemptDeadlineNanos,
            timeout,
            resp.clearReadTimeout());
      } finally {
        if (!handOffAttempt) {
          closeQuietly(resp.body());
        }
      }
    }
  }

  private AttemptResponse sendRawAttempt(
      OperationSpec spec,
      PreparedRequest prepared,
      Map<String, List<String>> headers,
      Duration timeout,
      long deadlineNanos,
      boolean handshakeOnlyTimeout,
      RequestCancelToken cancelToken,
      List<String> extraSecrets)
      throws IOException, InterruptedException {
    // Non-retryable endpoints (such as batchDownload) must never replay at the HTTP stack level;
    // OpenJDK's HttpClient and HttpURLConnection internally retry GET requests on EOF, so we use
    // SingleShotHttp1Transport unless the caller injected a custom HttpClient.
    if (!spec.retryable() && options.httpClient() == null) {
      SingleShotHttp1Transport.Response single =
          SingleShotHttp1Transport.send(
              spec.method(),
              prepared.url(),
              headers,
              prepared.bodyBytes(),
              prepared.bodyStreamFactory(),
              timeout,
              cancelToken,
              extraSecrets);
      String requestId = extractRequestId(single.headers());
      RawResponse raw =
          new RawResponse(single.statusCode(), single.headers(), requestId, prepared.url());
      return new AttemptResponse(single.body(), null, raw, single.clearReadTimeout());
    }

    HttpRequest.Builder reqBuilder =
        HttpRequest.newBuilder().uri(URI.create(prepared.url()));
    for (Map.Entry<String, List<String>> e : headers.entrySet()) {
      String key = e.getKey();
      if (isRestrictedHttpClientHeader(key)) {
        continue;
      }
      for (String value : e.getValue()) {
        reqBuilder.header(key, value);
      }
    }

    HttpRequest.BodyPublisher publisher;
    if (prepared.bodyStreamFactory() != null) {
      publisher = HttpRequest.BodyPublishers.ofInputStream(prepared.bodyStreamFactory());
    } else if (prepared.hasBody()) {
      publisher = HttpRequest.BodyPublishers.ofByteArray(prepared.bodyBytes());
    } else {
      publisher = HttpRequest.BodyPublishers.noBody();
    }
    reqBuilder.method(spec.method(), publisher);

    long remainingMs = computeRemainingTimeoutMs(deadlineNanos, timeout, prepared.url(), extraSecrets);
    if (!handshakeOnlyTimeout && remainingMs > 0L) {
      reqBuilder.timeout(Duration.ofMillis(remainingMs));
    }
    HttpRequest request = reqBuilder.build();

    if (!handshakeOnlyTimeout) {
      CompletableFuture<HttpResponse<byte[]>> future =
          httpClient.sendAsync(request, HttpResponse.BodyHandlers.ofByteArray());
      if (cancelToken != null) {
        cancelToken.register(() -> future.cancel(true));
      }
      HttpResponse<byte[]> response =
          awaitHttpFuture(future, deadlineNanos, timeout, cancelToken, prepared.url(), extraSecrets);
      String requestId = extractRequestId(response.headers());
      RawResponse raw =
          new RawResponse(response.statusCode(), response.headers(), requestId, prepared.url());
      byte[] body = response.body() == null ? new byte[0] : response.body();
      return new AttemptResponse(null, body, raw, () -> {});
    }

    CompletableFuture<HttpResponse<InputStream>> future =
        httpClient.sendAsync(request, HttpResponse.BodyHandlers.ofInputStream());
    if (cancelToken != null) {
      cancelToken.register(() -> future.cancel(true));
    }
    HttpResponse<InputStream> response =
        awaitHttpFuture(future, deadlineNanos, timeout, cancelToken, prepared.url(), extraSecrets);
    String requestId = extractRequestId(response.headers());
    RawResponse raw =
        new RawResponse(response.statusCode(), response.headers(), requestId, prepared.url());
    return new AttemptResponse(response.body(), null, raw, () -> {});
  }

  private <R> HttpResponse<R> awaitHttpFuture(
      CompletableFuture<HttpResponse<R>> future,
      long deadlineNanos,
      Duration timeout,
      RequestCancelToken cancelToken,
      String url,
      List<String> extraSecrets)
      throws IOException, InterruptedException {
    try {
      if (deadlineNanos > 0L) {
        long remainingMs = deadlineNanos - System.nanoTime();
        long waitMs = TimeUnit.NANOSECONDS.toMillis(remainingMs);
        if (remainingMs <= 0L) {
          future.cancel(true);
          throw new FastGPTTimeoutException(
              formatTimeoutMessage(timeout), 0, 0, "TIMEOUT", "", url, null, null, extraSecrets);
        }
        return future.get(Math.max(1L, waitMs), TimeUnit.MILLISECONDS);
      }
      return future.get();
    } catch (CancellationException cancelEx) {
      throw new FastGPTAbortedException(
          "Request was canceled", 0, 0, "ABORTED", "", url, null, cancelEx, extraSecrets);
    } catch (TimeoutException timeoutEx) {
      future.cancel(true);
      throw new FastGPTTimeoutException(
          formatTimeoutMessage(timeout), 0, 0, "TIMEOUT", "", url, null, timeoutEx, extraSecrets);
    } catch (ExecutionException execEx) {
      ensureNotCanceled(cancelToken, url, extraSecrets);
      Throwable cause = execEx.getCause();
      if (cause instanceof HttpTimeoutException) {
        throw (IOException) cause;
      }
      if (cause instanceof IOException ioEx) {
        throw ioEx;
      }
      if (cause instanceof InterruptedException intEx) {
        throw intEx;
      }
      if (cause instanceof FastGPTException fastEx) {
        throw fastEx;
      }
      throw new IOException(
          cause == null ? execEx.getMessage() : cause.getMessage(),
          cause == null ? execEx : cause);
    }
  }

  private byte[] readAllWithDeadline(
      InputStream stream,
      long deadlineNanos,
      RequestCancelToken cancelToken,
      Duration timeout,
      String requestId,
      String url,
      List<String> extraSecrets) {
    if (stream == null) {
      return new byte[0];
    }
    AtomicBoolean timedOut = new AtomicBoolean(false);
    ScheduledFuture<?> timeoutTask = null;
    if (deadlineNanos > 0L) {
      long remainingNanos = deadlineNanos - System.nanoTime();
      if (remainingNanos <= 0L) {
        closeQuietly(stream);
        throw new FastGPTTimeoutException(
            formatTimeoutMessage(timeout), 0, 0, "TIMEOUT", requestId, url, null, null, extraSecrets);
      }
      timeoutTask =
          timeoutScheduler.schedule(
              () -> {
                timedOut.set(true);
                closeQuietly(stream);
              },
              Math.max(1L, TimeUnit.NANOSECONDS.toMillis(remainingNanos)),
              TimeUnit.MILLISECONDS);
    }
    if (cancelToken != null) {
      cancelToken.register(() -> closeQuietly(stream));
    }
    try (stream) {
      byte[] bytes = stream.readAllBytes();
      if (timedOut.get()) {
        throw new FastGPTTimeoutException(
            formatTimeoutMessage(timeout), 0, 0, "TIMEOUT", requestId, url, null, null, extraSecrets);
      }
      ensureNotCanceled(cancelToken, url, extraSecrets);
      return bytes;
    } catch (FastGPTException fastEx) {
      throw fastEx;
    } catch (IOException ex) {
      if (timedOut.get()) {
        throw new FastGPTTimeoutException(
            formatTimeoutMessage(timeout), 0, 0, "TIMEOUT", requestId, url, null, ex, extraSecrets);
      }
      ensureNotCanceled(cancelToken, url, extraSecrets);
      throw new FastGPTNetworkException(
          SecretRedactor.redact(
              ex.getMessage() == null ? "Failed reading response body" : ex.getMessage(),
              extraSecrets),
          0,
          0,
          "NETWORK_ERROR",
          requestId,
          url,
          null,
          ex,
          extraSecrets);
    } finally {
      if (timeoutTask != null) {
        timeoutTask.cancel(false);
      }
    }
  }

  private PreparedRequest prepareRequest(
      OperationSpec spec,
      Object input,
      Map<String, Object> fixedFields,
      RequestOptions reqOpts,
      String acceptHeader)
      throws IOException {
    validateOptionsIdentity(reqOpts.identity(), "RequestOptions");

    ObjectNode fieldsNode = extractFieldsObjectNode(input);
    boolean hasUidField = fieldsNode.hasNonNull("customUid");
    boolean hasApField = fieldsNode.hasNonNull("authProxy");
    if (hasUidField && hasApField) {
      throw new FastGPTBadRequestException(
          "Request payload \"customUid\" and \"authProxy\" are mutually exclusive and cannot be set together.",
          400,
          0,
          "BAD_REQUEST",
          "",
          "",
          null,
          null,
          List.of());
    }

    Identity effectiveIdentity = resolveEffectiveIdentity(fieldsNode, reqOpts);

    String routePath = normalizeRoutePath(spec.path());
    Map<String, Boolean> consumedKeys = new LinkedHashMap<>();
    for (String pathParam : spec.pathParams()) {
      JsonNode valNode = fieldsNode.get(pathParam);
      String scalar = valNode == null || valNode.isNull() ? "" : formatJsonScalar(valNode);
      if (scalar.isEmpty()) {
        throw new FastGPTBadRequestException(
            "Missing required path parameter \""
                + pathParam
                + "\" for "
                + spec.method()
                + " "
                + spec.path(),
            400,
            0,
            "BAD_REQUEST",
            "",
            "",
            null,
            null,
            List.of());
      }
      routePath = routePath.replace("{" + pathParam + "}", urlEncode(scalar));
      consumedKeys.put(pathParam, Boolean.TRUE);
    }

    ObjectNode queryNode = JsonCodec.mapper().createObjectNode();
    for (String queryParam : spec.queryParams()) {
      if (fieldsNode.has(queryParam)) {
        JsonNode qVal = fieldsNode.get(queryParam);
        if (qVal != null && !qVal.isNull()) {
          queryNode.set(queryParam, qVal);
        }
      }
      consumedKeys.put(queryParam, Boolean.TRUE);
    }
    injectContext(
        queryNode, spec, OperationSpec.ContextCarrier.QUERY, reqOpts, effectiveIdentity);

    String fullUrl = normalizedBaseUrl + routePath + encodeQueryString(queryNode);

    Map<String, List<String>> headers = new LinkedHashMap<>();
    setSingleHeader(headers, "Accept", acceptHeader);
    setSingleHeader(headers, "X-FastGPT-Client", FastGPTVersion.CLIENT_HEADER_VALUE);
    copyHeaders(options.defaultHeaders(), headers);
    copyHeaders(reqOpts.headers(), headers);

    if (spec.contentType() == OperationSpec.RequestContentType.NONE) {
      return new PreparedRequest(fullUrl, headers, null, null, false, true);
    }

    ObjectNode remainingNode = JsonCodec.mapper().createObjectNode();
    Iterator<Map.Entry<String, JsonNode>> fieldIter = fieldsNode.fields();
    while (fieldIter.hasNext()) {
      Map.Entry<String, JsonNode> entry = fieldIter.next();
      if (!consumedKeys.containsKey(entry.getKey())) {
        remainingNode.set(entry.getKey(), entry.getValue());
      }
    }
    for (Map.Entry<String, Object> entry : fixedFields.entrySet()) {
      remainingNode.set(entry.getKey(), JsonCodec.mapper().valueToTree(entry.getValue()));
    }
    injectContext(
        remainingNode, spec, OperationSpec.ContextCarrier.BODY, reqOpts, effectiveIdentity);

    if (spec.contentType() == OperationSpec.RequestContentType.MULTIPART) {
      Object fileValue = null;
      if (input instanceof MultipartPayloadSource src) {
        fileValue = src.multipartFileValue();
      } else if (input instanceof Map<?, ?> map) {
        fileValue = map.get(spec.fileFieldName());
      }
      remainingNode.remove(spec.fileFieldName());
      MultipartEncoder.EncodedMultipart encoded =
          MultipartEncoder.encodeFileAndJsonData(
              spec.fileFieldName(), fileValue, remainingNode, fullUrl);
      setSingleHeader(headers, "Content-Type", encoded.contentTypeHeader());
      return new PreparedRequest(
          fullUrl, headers, null, encoded.bodyStreamFactory(), true, encoded.replayable());
    }

    if (firstHeaderIgnoreCaseList(headers, "Content-Type") == null) {
      setSingleHeader(headers, "Content-Type", "application/json");
    }
    byte[] jsonBytes = JsonCodec.writeValueAsBytes(remainingNode);
    return new PreparedRequest(fullUrl, headers, jsonBytes, null, true, true);
  }

  private static ObjectNode extractFieldsObjectNode(Object input) throws IOException {
    if (input == null) {
      return JsonCodec.mapper().createObjectNode();
    }
    if (input instanceof Map<?, ?> map) {
      ObjectNode obj = JsonCodec.mapper().createObjectNode();
      for (Map.Entry<?, ?> entry : map.entrySet()) {
        if (entry.getKey() != null) {
          obj.set(String.valueOf(entry.getKey()), JsonCodec.mapper().valueToTree(entry.getValue()));
        }
      }
      return obj;
    }
    byte[] bytes = JsonCodec.writeValueAsBytes(input);
    JsonNode tree = JsonCodec.readTree(bytes);
    if (tree instanceof ObjectNode obj) {
      return obj;
    }
    return JsonCodec.mapper().createObjectNode();
  }

  private Identity resolveEffectiveIdentity(ObjectNode fieldsNode, RequestOptions reqOpts) {
    if (reqOpts.identity() != null) {
      return reqOpts.identity();
    }
    boolean hasUid = fieldsNode.hasNonNull("customUid");
    boolean hasAp = fieldsNode.hasNonNull("authProxy");
    if (hasUid || hasAp) {
      JsonNode apNode = fieldsNode.get("authProxy");
      if (apNode != null && apNode.isTextual()) {
        return null;
      }
      JsonNode uidNode = fieldsNode.get("customUid");
      if (uidNode != null && uidNode.isTextual() && !uidNode.asText().isBlank()) {
        return Identity.customUid(uidNode.asText());
      }
      if (apNode != null && apNode.isObject()) {
        String tmbId = apNode.path("tmbId").asText("");
        String username = apNode.path("username").asText("");
        if (!tmbId.isBlank()) {
          return Identity.authProxy(AuthProxy.byTmbId(tmbId));
        }
        if (!username.isBlank()) {
          return Identity.authProxy(AuthProxy.byUsername(username));
        }
      }
      return null;
    }
    return options.identity();
  }

  private void injectContext(
      ObjectNode target,
      OperationSpec spec,
      OperationSpec.ContextCarrier carrier,
      RequestOptions reqOpts,
      Identity identity) {
    if (spec.appIdCarrier() == carrier) {
      if (reqOpts.appId() != null && !reqOpts.appId().isBlank()) {
        target.put("appId", reqOpts.appId());
      } else if (!target.has("appId")
          && options.defaultAppId() != null
          && !options.defaultAppId().isBlank()) {
        target.put("appId", options.defaultAppId());
      }
    }
    if (spec.identityCarrier() == carrier && identity != null) {
      if (identity.customUid() != null && !identity.customUid().isBlank()) {
        target.put("customUid", identity.customUid());
        target.remove("authProxy");
      } else if (identity.authProxy() != null) {
        target.set("authProxy", JsonCodec.mapper().valueToTree(identity.authProxy()));
        target.remove("customUid");
      }
    }
  }

  private <T> T unwrapJsonResponse(
      OperationSpec spec,
      RawResponse raw,
      byte[] rawBytes,
      Type targetType,
      List<String> extraSecrets) {
    String trimmed = new String(rawBytes, StandardCharsets.UTF_8).trim();
    if (trimmed.isEmpty()) {
      return null;
    }

    try {
      JsonNode root = JsonCodec.readTree(trimmed);
      if (root.isObject()) {
        JsonNode codeNode = root.get("code");
        if (codeNode != null && codeNode.isNumber()) {
          int code = codeNode.asInt();
          if (code >= 400
              || (spec.responseMode() == OperationSpec.ResponseMode.ENVELOPE && code != 200)) {
            String statusText = root.path("statusText").asText("");
            String message =
                nonEmpty(
                    root.path("message").asText(""),
                    nonEmpty(statusText, "FastGPT API error (code " + code + ")"));
            JsonNode data = root.has("data") && !root.get("data").isNull() ? root.get("data") : null;
            throw ErrorMapper.mapApiError(
                message,
                raw.statusCode(),
                code,
                statusText,
                raw.requestId(),
                raw.url(),
                data,
                null,
                extraSecrets);
          }
        }
        if (spec.responseMode() == OperationSpec.ResponseMode.VOID || targetType == Void.class) {
          return null;
        }
        if (spec.responseMode() == OperationSpec.ResponseMode.ENVELOPE
            && codeNode != null
            && root.has("data")) {
          JsonNode dataNode = root.get("data");
          if (targetType == JsonNode.class) {
            @SuppressWarnings("unchecked")
            T res = (T) dataNode;
            return res;
          }
          if (dataNode == null || dataNode.isNull()) {
            return null;
          }
          return JsonCodec.treeToValue(dataNode, targetType);
        }
      }

      if (spec.responseMode() == OperationSpec.ResponseMode.VOID || targetType == Void.class) {
        return null;
      }
      if (targetType == JsonNode.class) {
        @SuppressWarnings("unchecked")
        T res = (T) root;
        return res;
      }
      return JsonCodec.treeToValue(root, targetType);
    } catch (FastGPTException ex) {
      throw ex;
    } catch (IOException ex) {
      throw new FastGPTException(
          "Failed to decode FastGPT API response",
          raw.statusCode(),
          0,
          "",
          raw.requestId(),
          raw.url(),
          null,
          ex,
          extraSecrets);
    }
  }

  private FastGPTException buildHttpError(
      RawResponse raw, byte[] rawBytes, List<String> extraSecrets) {
    int status = raw.statusCode();
    if (status >= 300 && status <= 399) {
      String location = raw.firstHeader("Location");
      String msg =
          location == null || location.isEmpty()
              ? "Request terminated with unfollowed HTTP " + status + " redirect"
              : "Request terminated with unfollowed HTTP "
                  + status
                  + " redirect to "
                  + SecretRedactor.redact(location, extraSecrets);
      return ErrorMapper.mapApiError(
          msg, status, 0, "", raw.requestId(), raw.url(), null, null, extraSecrets);
    }

    String rawText = new String(rawBytes, StandardCharsets.UTF_8).trim();
    if (rawText.startsWith("{")) {
      try {
        JsonNode root = JsonCodec.readTree(rawText);
        if (root.isObject()) {
          int code = root.has("code") && root.get("code").isNumber() ? root.get("code").asInt() : 0;
          String statusText = root.path("statusText").asText("");
          String msg = root.path("message").asText("");
          if (msg.isEmpty() && root.path("error").isObject()) {
            msg = root.path("error").path("message").asText("");
          }
          msg = nonEmpty(msg, nonEmpty(statusText, "Request failed with HTTP " + status));
          JsonNode data = root.has("data") && !root.get("data").isNull() ? root.get("data") : null;
          return ErrorMapper.mapApiError(
              msg, status, code, statusText, raw.requestId(), raw.url(), data, null, extraSecrets);
        }
      } catch (IOException ignored) {
      }
    }

    String snippet = rawText.length() > 300 ? rawText.substring(0, 300) : rawText;
    String msg = nonEmpty(snippet, "Request failed with HTTP " + status);
    return ErrorMapper.mapApiError(
        msg, status, 0, "", raw.requestId(), raw.url(), null, null, extraSecrets);
  }

  private String resolveApiKey(RequestOptions reqOpts, String url, List<String> extraSecrets) {
    if (reqOpts.apiKey() != null && !reqOpts.apiKey().isBlank()) {
      return reqOpts.apiKey().trim();
    }
    if (options.apiKeyProvider() != null) {
      try {
        String provided = options.apiKeyProvider().get();
        if (provided != null && !provided.isBlank()) {
          return provided.trim();
        }
      } catch (Throwable err) {
        throw new FastGPTAuthException(
            "Failed to resolve FastGPT API Key",
            401,
            0,
            "AUTH_PROVIDER_FAILED",
            "",
            url,
            null,
            err,
            extraSecrets);
      }
    }
    if (options.apiKey() != null && !options.apiKey().isBlank()) {
      return options.apiKey().trim();
    }
    String envKey = System.getenv("FASTGPT_API_KEY");
    return envKey != null && !envKey.isBlank() ? envKey.trim() : "";
  }

  private Duration resolveTimeout(RequestOptions reqOpts) {
    return reqOpts.timeout() != null ? reqOpts.timeout() : options.timeout();
  }

  private int resolveMaxRetries(
      OperationSpec spec,
      PreparedRequest prepared,
      RequestOptions reqOpts,
      boolean disableDefaultRetry) {
    if (!spec.retryable() || !prepared.replayable()) {
      return 0;
    }
    if (reqOpts.maxRetries() != null) {
      return Math.max(0, reqOpts.maxRetries());
    }
    if (disableDefaultRetry) {
      return 0;
    }
    return "GET".equalsIgnoreCase(spec.method()) ? Math.max(0, options.maxRetries()) : 0;
  }

  private static long computeDeadlineNanos(Duration timeout) {
    if (timeout == null || timeout.isZero() || timeout.isNegative()) {
      return 0L;
    }
    return System.nanoTime() + timeout.toNanos();
  }

  private static long computeRemainingTimeoutMs(
      long deadlineNanos, Duration timeout, String url, List<String> extraSecrets) {
    if (deadlineNanos <= 0L) {
      return 0L;
    }
    long remainingNanos = deadlineNanos - System.nanoTime();
    if (remainingNanos <= 0L) {
      throw new FastGPTTimeoutException(
          formatTimeoutMessage(timeout), 0, 0, "TIMEOUT", "", url, null, null, extraSecrets);
    }
    return Math.max(1L, TimeUnit.NANOSECONDS.toMillis(remainingNanos));
  }

  private static String formatTimeoutMessage(Duration timeout) {
    return timeout != null
        ? "Request timed out after " + timeout.toMillis() + "ms"
        : "Request timed out";
  }

  private static void ensureNotCanceled(
      RequestCancelToken cancelToken, String url, List<String> extraSecrets) {
    if (cancelToken != null && cancelToken.isCanceled()) {
      throw new FastGPTAbortedException(
          "Request was canceled", 0, 0, "ABORTED", "", url, null, null, extraSecrets);
    }
  }

  private static void validateOptionsIdentity(Identity identity, String source) {
    if (identity == null) {
      return;
    }
    if (identity.customUid() != null
        && !identity.customUid().isBlank()
        && identity.authProxy() != null) {
      throw new FastGPTBadRequestException(
          source
              + " \"customUid\" and \"authProxy\" are mutually exclusive and cannot be set together",
          400,
          0,
          "BAD_REQUEST",
          "",
          "",
          null,
          null,
          List.of());
    }
  }

  private static long computeBackoffMs(int attempt, String retryAfterHeader) {
    if (retryAfterHeader != null && !retryAfterHeader.isBlank()) {
      String trimmed = retryAfterHeader.trim();
      try {
        double seconds = Double.parseDouble(trimmed);
        if (seconds >= 0 && !Double.isNaN(seconds) && !Double.isInfinite(seconds)) {
          return Math.min(MAX_RETRY_AFTER_MS, (long) (seconds * 1000.0));
        }
      } catch (NumberFormatException ignored) {
      }
      try {
        ZonedDateTime target = ZonedDateTime.parse(trimmed, DateTimeFormatter.RFC_1123_DATE_TIME);
        long diffMs = Duration.between(Instant.now(), target.toInstant()).toMillis();
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(0L, diffMs));
      } catch (Exception ignored) {
      }
    }
    long base = INITIAL_RETRY_BACKOFF_MS * (1L << Math.min(10, attempt));
    long capped = Math.min(MAX_RETRY_BACKOFF_MS, base);
    long jitter = ThreadLocalRandom.current().nextLong(100L);
    return Math.min(MAX_RETRY_BACKOFF_MS, capped + jitter);
  }

  private static void sleepBackoff(
      long millis, RequestCancelToken cancelToken, String url, List<String> extraSecrets) {
    ensureNotCanceled(cancelToken, url, extraSecrets);
    if (millis <= 0L) {
      return;
    }
    try {
      Thread.sleep(millis);
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new FastGPTAbortedException(
          "Request retry backoff was interrupted",
          0,
          0,
          "ABORTED",
          "",
          url,
          null,
          ex,
          extraSecrets);
    }
    ensureNotCanceled(cancelToken, url, extraSecrets);
  }

  private static String encodeQueryString(ObjectNode queryNode) {
    if (queryNode == null || queryNode.isEmpty()) {
      return "";
    }
    List<String> pairs = new ArrayList<>();
    Iterator<Map.Entry<String, JsonNode>> iter = queryNode.fields();
    while (iter.hasNext()) {
      Map.Entry<String, JsonNode> entry = iter.next();
      String key = entry.getKey();
      JsonNode value = entry.getValue();
      if (value == null || value.isNull()) {
        continue;
      }
      if (value instanceof ArrayNode arr) {
        for (JsonNode item : arr) {
          if (item != null && !item.isNull()) {
            pairs.add(urlEncode(key) + "=" + urlEncode(formatJsonScalar(item)));
          }
        }
      } else if (value.isObject()) {
        try {
          pairs.add(urlEncode(key) + "=" + urlEncode(JsonCodec.writeValueAsString(value)));
        } catch (IOException ignored) {
        }
      } else {
        pairs.add(urlEncode(key) + "=" + urlEncode(formatJsonScalar(value)));
      }
    }
    return pairs.isEmpty() ? "" : "?" + String.join("&", pairs);
  }

  private static String urlEncode(String value) {
    return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
  }

  private static String formatJsonScalar(JsonNode node) {
    if (node == null || node.isNull()) {
      return "";
    }
    return node.isValueNode() ? node.asText("") : node.toString();
  }

  private static String normalizeApiBaseUrl(String rawBaseUrl) {
    String candidate = rawBaseUrl == null ? "" : rawBaseUrl.trim();
    if (candidate.isEmpty()) {
      String env = System.getenv("FASTGPT_BASE_URL");
      candidate = env == null ? "" : env.trim();
    }
    if (candidate.isEmpty()) {
      candidate = FastGPTClientOptions.DEFAULT_BASE_URL;
    }
    while (candidate.endsWith("/")) {
      candidate = candidate.substring(0, candidate.length() - 1);
    }
    if (candidate.endsWith("/api")) {
      return candidate;
    }
    return candidate + "/api";
  }

  private static String normalizeRoutePath(String specPath) {
    if (specPath == null || specPath.isEmpty()) {
      return "/";
    }
    if (specPath.startsWith("/api/")) {
      return "/" + specPath.substring("/api/".length());
    }
    return specPath.startsWith("/") ? specPath : "/" + specPath;
  }

  private static String extractRequestId(HttpHeaders headers) {
    if (headers == null) {
      return "";
    }
    return headers
        .firstValue("X-Request-Id")
        .or(() -> headers.firstValue("X-Fastgpt-Request-Id"))
        .orElse("");
  }

  private static long parseContentLength(String value) {
    if (value == null || value.isBlank()) {
      return -1L;
    }
    try {
      return Long.parseLong(value.trim());
    } catch (NumberFormatException ignored) {
      return -1L;
    }
  }

  private static String formatBearer(String apiKey) {
    String trimmed = apiKey.trim();
    return trimmed.regionMatches(true, 0, "Bearer ", 0, 7) ? trimmed : "Bearer " + trimmed;
  }

  private static boolean isRestrictedHttpClientHeader(String name) {
    if (name == null) {
      return true;
    }
    return switch (name.toLowerCase(Locale.ROOT)) {
      case "connection", "content-length", "expect", "host", "upgrade" -> true;
      default -> false;
    };
  }

  private static void copyHeaders(Map<String, String> src, Map<String, List<String>> dst) {
    if (src == null || src.isEmpty()) {
      return;
    }
    for (Map.Entry<String, String> e : src.entrySet()) {
      if (e.getKey() == null || e.getValue() == null) {
        continue;
      }
      setSingleHeader(dst, e.getKey(), e.getValue());
    }
  }

  private static void setSingleHeader(
      Map<String, List<String>> headers, String name, String value) {
    String existingKey = findHeaderKeyIgnoreCase(headers, name);
    if (existingKey != null && !existingKey.equals(name)) {
      headers.remove(existingKey);
    }
    headers.put(name, List.of(value));
  }

  private static String firstHeaderIgnoreCase(Map<String, String> headers, String name) {
    if (headers == null || name == null) {
      return null;
    }
    for (Map.Entry<String, String> entry : headers.entrySet()) {
      if (entry.getKey() != null && entry.getKey().equalsIgnoreCase(name)) {
        return entry.getValue();
      }
    }
    return null;
  }

  private static String firstHeaderIgnoreCaseList(Map<String, List<String>> headers, String name) {
    String key = findHeaderKeyIgnoreCase(headers, name);
    if (key == null) {
      return null;
    }
    List<String> values = headers.get(key);
    return values == null || values.isEmpty() ? null : values.get(0);
  }

  private static String findHeaderKeyIgnoreCase(Map<String, List<String>> headers, String name) {
    if (headers == null || name == null) {
      return null;
    }
    for (String key : headers.keySet()) {
      if (key != null && key.equalsIgnoreCase(name)) {
        return key;
      }
    }
    return null;
  }

  private static void closeQuietly(InputStream stream) {
    if (stream != null) {
      try {
        stream.close();
      } catch (IOException ignored) {
      }
    }
  }

  private static void drainAndCloseQuietly(InputStream stream, int maxBytes) {
    if (stream == null) {
      return;
    }
    try (stream) {
      byte[] buf = new byte[1024];
      int remaining = maxBytes;
      while (remaining > 0) {
        int n = stream.read(buf, 0, Math.min(buf.length, remaining));
        if (n < 0) {
          break;
        }
        remaining -= n;
      }
    } catch (IOException ignored) {
    }
  }

  private static void captureRawResponse(RequestOptions reqOpts, RawResponse raw) {
    if (reqOpts != null && reqOpts.rawResponseConsumer() != null) {
      reqOpts.rawResponseConsumer().accept(raw);
    }
  }

  private SecretScope createInitialSecrets(RequestOptions reqOpts) {
    SecretScope scope = new SecretScope();
    if (options.apiKey() != null && !options.apiKey().isBlank()) {
      scope.add(options.apiKey());
    }
    if (reqOpts != null && reqOpts.apiKey() != null && !reqOpts.apiKey().isBlank()) {
      scope.add(reqOpts.apiKey());
    }
    scope.addFromStringHeaders(options.defaultHeaders());
    if (reqOpts != null) {
      scope.addFromStringHeaders(reqOpts.headers());
    }
    return scope;
  }

  private void notifyRequestHook(
      OperationSpec spec,
      String url,
      Map<String, List<String>> headers,
      int attempt,
      List<String> extraSecrets) {
    FastGPTHooks hooks = options.hooks();
    if (hooks == null || hooks.onRequest() == null) {
      return;
    }
    try {
      hooks
          .onRequest()
          .accept(
              new FastGPTHooks.RequestHookContext(
                  spec.id(),
                  spec.method(),
                  SecretRedactor.redact(url, extraSecrets),
                  SecretRedactor.redactHeaders(headers, extraSecrets),
                  attempt));
    } catch (Throwable ignored) {
    }
  }

  private void notifyResponseHook(
      OperationSpec spec,
      RawResponse raw,
      long durationMs,
      int attempt,
      List<String> extraSecrets) {
    FastGPTHooks hooks = options.hooks();
    if (hooks == null || hooks.onResponse() == null) {
      return;
    }
    try {
      hooks
          .onResponse()
          .accept(
              new FastGPTHooks.ResponseHookContext(
                  spec.id(),
                  spec.method(),
                  SecretRedactor.redact(raw.url(), extraSecrets),
                  raw.statusCode(),
                  raw.requestId(),
                  Duration.ofMillis(durationMs),
                  attempt));
    } catch (Throwable ignored) {
    }
  }

  private void reportErrorHook(
      OperationSpec spec,
      String url,
      long startedNanos,
      int attempt,
      FastGPTException ex,
      List<String> extraSecrets) {
    FastGPTHooks hooks = options.hooks();
    if (hooks == null || hooks.onError() == null) {
      return;
    }
    try {
      long durationMs = (System.nanoTime() - startedNanos) / 1_000_000L;
      FastGPTException sanitized = ErrorMapper.sanitizeForObservability(ex, extraSecrets);
      hooks
          .onError()
          .accept(
              new FastGPTHooks.ErrorHookContext(
                  spec.id(),
                  SecretRedactor.redact(url, extraSecrets),
                  sanitized,
                  Duration.ofMillis(durationMs),
                  attempt));
    } catch (Throwable ignored) {
    }
  }

  private static String nonEmpty(String primary, String fallback) {
    return primary != null && !primary.isEmpty() ? primary : fallback;
  }

  private record PreparedRequest(
      String url,
      Map<String, List<String>> headers,
      byte[] bodyBytes,
      Supplier<InputStream> bodyStreamFactory,
      boolean hasBody,
      boolean replayable) {}

  private record AttemptResponse(
      InputStream body,
      byte[] bufferedBodyBytes,
      RawResponse raw,
      Runnable clearReadTimeout) {}

  private record AttemptResult(
      InputStream body,
      byte[] bufferedBodyBytes,
      RawResponse raw,
      int attempt,
      long deadlineNanos,
      Duration timeout,
      Runnable clearReadTimeout) {}

  static final class RequestCancelToken {
    private boolean canceled = false;
    private final List<Runnable> onCancel = new ArrayList<>();

    synchronized boolean isCanceled() {
      return canceled;
    }

    synchronized void register(Runnable action) {
      if (action == null) {
        return;
      }
      if (canceled) {
        try {
          action.run();
        } catch (Throwable ignored) {
        }
      } else {
        onCancel.add(action);
      }
    }

    void cancel() {
      List<Runnable> actions;
      synchronized (this) {
        if (canceled) {
          return;
        }
        canceled = true;
        actions = List.copyOf(onCancel);
        onCancel.clear();
      }
      for (Runnable action : actions) {
        try {
          action.run();
        } catch (Throwable ignored) {
        }
      }
    }
  }

  private static final class SecretScope {
    private final List<String> secrets = new ArrayList<>();

    synchronized void add(String value) {
      if (value == null) {
        return;
      }
      String trimmed = value.trim();
      if (trimmed.isEmpty()) {
        return;
      }
      if (!secrets.contains(trimmed)) {
        secrets.add(trimmed);
      }
      if (trimmed.regionMatches(true, 0, "Bearer ", 0, 7)) {
        String bare = trimmed.substring(7).trim();
        if (!bare.isEmpty() && !secrets.contains(bare)) {
          secrets.add(bare);
        }
      }
    }

    synchronized void addFromStringHeaders(Map<String, String> headers) {
      if (headers == null || headers.isEmpty()) {
        return;
      }
      for (Map.Entry<String, String> e : headers.entrySet()) {
        if (e.getKey() != null
            && SecretRedactor.isSensitiveHeaderName(e.getKey())
            && e.getValue() != null) {
          add(e.getValue());
        }
      }
    }

    synchronized void addFromHeaders(Map<String, List<String>> headers) {
      if (headers == null || headers.isEmpty()) {
        return;
      }
      for (Map.Entry<String, List<String>> e : headers.entrySet()) {
        if (e.getKey() != null
            && SecretRedactor.isSensitiveHeaderName(e.getKey())
            && e.getValue() != null) {
          for (String v : e.getValue()) {
            add(v);
          }
        }
      }
    }

    synchronized List<String> snapshot() {
      return List.copyOf(secrets);
    }
  }
}
