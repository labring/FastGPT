package cn.fastgpt.sdk;

import static org.junit.jupiter.api.Assertions.*;

import cn.fastgpt.sdk.errors.FastGPTAuthException;
import cn.fastgpt.sdk.errors.FastGPTBadRequestException;
import cn.fastgpt.sdk.errors.FastGPTConflictException;
import cn.fastgpt.sdk.errors.FastGPTException;
import cn.fastgpt.sdk.errors.FastGPTNetworkException;
import cn.fastgpt.sdk.errors.FastGPTServerException;
import cn.fastgpt.sdk.errors.FastGPTTimeoutException;
import cn.fastgpt.sdk.generated.models.ChatCompletionsV2Params;
import cn.fastgpt.sdk.generated.models.ChatHistoriesListParams;
import cn.fastgpt.sdk.generated.models.ChatMessage;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsBatchDownloadParams;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsCreateByLocalFileParams;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsCreateByLocalFileRes;
import cn.fastgpt.sdk.generated.models.DatasetsListParams;
import cn.fastgpt.sdk.generated.models.DatasetsListRes;
import cn.fastgpt.sdk.generated.models.ModelsListRes;
import cn.fastgpt.sdk.sse.ChatStream;
import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

class ClientTransportTest {

  @Test
  void authPrecedenceAndPublicEndpointWithoutKey() throws Exception {
    List<String> authHeaders = new CopyOnWriteArrayList<>();
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/core/ai/model/list",
        ex -> {
          authHeaders.add(ex.getRequestHeaders().getFirst("Authorization"));
          byte[] body =
              "{\"code\":200,\"data\":{\"models\":[]}}".getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, body.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(body);
          }
        });
    server.createContext(
        "/api/core/dataset/list",
        ex -> {
          authHeaders.add(ex.getRequestHeaders().getFirst("Authorization"));
          byte[] body =
              "{\"code\":200,\"data\":{\"list\":[],\"total\":0}}".getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, body.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(body);
          }
        });
    server.start();
    try {
      String baseUrl = "http://127.0.0.1:" + server.getAddress().getPort();

      // Public model list succeeds without API key
      try (FastGPTClient anon = FastGPTClient.builder().baseUrl(baseUrl).build()) {
        ModelsListRes res = anon.models().list();
        assertNotNull(res.models());

        // Non-public endpoint requires key before sending HTTP request
        assertThrows(
            FastGPTAuthException.class,
            () -> anon.datasets().list(DatasetsListParams.builder().build()));
      }

      // RequestOptions overrides provider which overrides client apiKey
      try (FastGPTClient client =
          FastGPTClient.builder()
              .baseUrl(baseUrl + "/api")
              .apiKey("fastgpt-client-secret-key-123456")
              .apiKeyProvider(() -> "fastgpt-provider-secret-key-654321")
              .build()) {
        client.datasets().list(DatasetsListParams.builder().build());
        client
            .datasets()
            .list(
                DatasetsListParams.builder().build(),
                RequestOptions.builder().apiKey("fastgpt-req-secret-key-999999").build());
      }

      assertNull(authHeaders.get(0));
      assertEquals("Bearer fastgpt-provider-secret-key-654321", authHeaders.get(1));
      assertEquals("Bearer fastgpt-req-secret-key-999999", authHeaders.get(2));
    } finally {
      server.stop(0);
    }
  }

  @Test
  void jsonFieldTriStateAndIdentityMutualExclusion() throws Exception {
    AtomicReference<String> capturedBody = new AtomicReference<>();
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/core/dataset/list",
        ex -> {
          capturedBody.set(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
          byte[] body =
              "{\"code\":200,\"data\":{\"list\":[],\"total\":0}}".getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, body.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(body);
          }
        });
    server.start();
    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey("fastgpt-test-key-abcdef")
            .build()) {

      DatasetsListParams params =
          DatasetsListParams.builder()
              .parentIdNull() // explicit null
              .searchKey("") // zero string must stay present
              .offset(0) // zero number must stay present
              .omitPageSize() // missing must be omitted
              .build();

      DatasetsListRes res = client.datasets().list(params);
      assertEquals(0.0, res.total());
      String json = capturedBody.get();
      assertTrue(json.contains("\"parentId\":null"), json);
      assertTrue(json.contains("\"searchKey\":\"\""), json);
      assertTrue(json.contains("\"offset\":0"), json);
      assertFalse(json.contains("\"pageSize\""), json);

      assertThrows(
          FastGPTBadRequestException.class,
          () ->
              client
                  .chat()
                  .histories()
                  .list(
                      ChatHistoriesListParams.builder()
                          .customUid("u1")
                          .authProxy(AuthProxy.byUsername("alice"))
                          .build()));
    } finally {
      server.stop(0);
    }
  }

  @Test
  void retriesGetWithRetryAfterAndRejectsRedirectsWithoutLeak() throws Exception {
    AtomicInteger getCalls = new AtomicInteger();
    AtomicInteger postCalls = new AtomicInteger();
    AtomicReference<RawResponse> capturedRaw = new AtomicReference<>();
    List<String> hookLog = new CopyOnWriteArrayList<>();

    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/core/dataset/detail",
        ex -> {
          int call = getCalls.incrementAndGet();
          if (call == 1) {
            ex.getResponseHeaders().add("Retry-After", "0");
            ex.sendResponseHeaders(429, -1);
            ex.close();
            return;
          }
          if (call == 2) {
            byte[] err = "{\"code\":503,\"message\":\"busy\"}".getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(503, err.length);
            try (OutputStream os = ex.getResponseBody()) {
              os.write(err);
            }
            return;
          }
          ex.getResponseHeaders().add("X-Request-Id", "req_get_ok");
          byte[] ok =
              "{\"code\":200,\"data\":{\"_id\":\"ds_1\",\"name\":\"KB\",\"type\":\"dataset\",\"avatar\":\"a\",\"intro\":\"\",\"vectorModel\":{\"model\":\"m\"},\"agentModel\":{\"model\":\"m\"},\"vlmModel\":{\"model\":\"m\"}}}"
                  .getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, ok.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(ok);
          }
        });
    server.createContext(
        "/api/core/dataset/list",
        ex -> {
          int call = postCalls.incrementAndGet();
          if (call == 1) {
            // Unfollowed 307 redirect with secret in Location
            ex.getResponseHeaders()
                .add("Location", "https://sso.example.com/auth?ticket=supersecret123456");
            ex.sendResponseHeaders(307, -1);
            ex.close();
            return;
          }
          ex.sendResponseHeaders(500, -1);
          ex.close();
        });
    server.start();

    String secret = "fastgpt-supersecret-token-xyz";
    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey(secret)
            .maxRetries(2)
            .hooks(
                FastGPTHooks.builder()
                    .onRequest(
                        ctx ->
                            hookLog.add(
                                "req:" + ctx.attempt() + ":" + ctx.headers().get("Authorization")))
                    .onResponse(ctx -> hookLog.add("res:" + ctx.statusCode()))
                    .onError(ctx -> hookLog.add("err:" + ctx.error().getMessage()))
                    .build())
            .build()) {

      var detail =
          client
              .datasets()
              .detail(
                  cn.fastgpt.sdk.generated.models.DatasetsDetailParams.builder()
                      .id("ds_1")
                      .build(),
                  RequestOptions.builder().onRawResponse(capturedRaw::set).build());
      assertEquals("ds_1", detail.id_());
      assertEquals(3, getCalls.get());
      assertEquals("req_get_ok", capturedRaw.get().requestId());
      assertTrue(hookLog.stream().noneMatch(s -> s.contains(secret)), "secret leaked in hooks");

      // Unfollowed 307 redirect maps to base FastGPTException (not FastGPTServerException) and scrubs ticket
      FastGPTException redirErr =
          assertThrows(
              FastGPTException.class,
              () -> client.datasets().list(DatasetsListParams.builder().build()));
      assertFalse(redirErr instanceof FastGPTServerException);
      assertEquals(307, redirErr.httpStatus());
      assertTrue(redirErr.getMessage().contains("ticket=****"));
      assertFalse(redirErr.getMessage().contains("supersecret123456"));
      assertEquals(1, postCalls.get());

      // Async client execution matches sync behavior
      try (FastGPTAsyncClient async = client.async()) {
        var asyncDetail =
            async
                .datasets()
                .detail(
                    cn.fastgpt.sdk.generated.models.DatasetsDetailParams.builder()
                        .id("ds_1")
                        .build())
                .join();
        assertEquals("KB", asyncDetail.name());
      }
    } finally {
      server.stop(0);
    }
  }

  @Test
  void batchDownloadIsStrictlySingleAttemptEvenOnSocketDropAndBinaryStreamHandlesEofCleanly()
      throws Exception {
    AtomicInteger tcpAccepts = new AtomicInteger();
    AtomicInteger onErrorCount = new AtomicInteger();
    try (ServerSocket rawServer = new ServerSocket(0)) {
      Thread acceptThread =
          new Thread(
              () -> {
                while (!rawServer.isClosed()) {
                  try (Socket sock = rawServer.accept()) {
                    tcpAccepts.incrementAndGet();
                    sock.getInputStream().read(new byte[1024]);
                    // Close cleanly BEFORE sending any HTTP response headers
                  } catch (IOException ignored) {
                    break;
                  }
                }
              });
      acceptThread.setDaemon(true);
      acceptThread.start();

      try (FastGPTClient client =
          FastGPTClient.builder()
              .baseUrl("http://127.0.0.1:" + rawServer.getLocalPort())
              .apiKey("fastgpt-binary-drop-secret-key")
              .maxRetries(3)
              .hooks(FastGPTHooks.builder().onError(e -> onErrorCount.incrementAndGet()).build())
              .build()) {

        assertThrows(
            FastGPTNetworkException.class,
            () ->
                client
                    .datasets()
                    .collections()
                    .batchDownload(
                        DatasetsCollectionsBatchDownloadParams.builder()
                            .ticket("dl-ticket-secret-123")
                            .build(),
                        RequestOptions.builder().maxRetries(3).build()));
        assertEquals(
            1,
            tcpAccepts.get(),
            "Non-retryable batchDownload must never replay across dropped TCP sockets");
        assertEquals(1, onErrorCount.get());
      }
    }

    // Normal BinaryStream EOF + post-EOF close() must NOT trigger onError (both fixed-length and chunked)
    AtomicInteger cleanDownloadErrors = new AtomicInteger();
    HttpServer okServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    okServer.createContext(
        "/api/core/dataset/collection/batchDownload",
        ex -> {
          String query = ex.getRequestURI().getRawQuery();
          byte[] zipBytes = "PK\u0003\u0004binary-zip-content".getBytes(StandardCharsets.ISO_8859_1);
          ex.getResponseHeaders().add("Content-Type", "application/zip");
          boolean chunked = query != null && query.contains("chunked");
          ex.sendResponseHeaders(200, chunked ? 0 : zipBytes.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(zipBytes);
          }
        });
    okServer.start();
    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + okServer.getAddress().getPort())
            .apiKey("fastgpt-binary-ok-key")
            .hooks(
                FastGPTHooks.builder()
                    .onError(e -> cleanDownloadErrors.incrementAndGet())
                    .build())
            .build()) {
      for (String ticket : List.of("dl-ticket-fixed", "dl-ticket-chunked")) {
        try (BinaryStream stream =
            client
                .datasets()
                .collections()
                .batchDownload(
                    DatasetsCollectionsBatchDownloadParams.builder().ticket(ticket).build())) {
          ByteArrayOutputStream buf = new ByteArrayOutputStream();
          stream.writeTo(buf);
          assertEquals("application/zip", stream.contentType());
          assertEquals("PK\u0003\u0004binary-zip-content", buf.toString(StandardCharsets.ISO_8859_1));
        }
      }
      assertEquals(0, cleanDownloadErrors.get());
    } finally {
      okServer.stop(0);
    }
  }

  @Test
  void multipartFileAndJsonDataPreservesFileAndNullDataFields() throws Exception {
    AtomicReference<String> contentTypeRef = new AtomicReference<>();
    AtomicReference<String> rawBodyRef = new AtomicReference<>();

    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/core/dataset/collection/create/localFile",
        ex -> {
          contentTypeRef.set(ex.getRequestHeaders().getFirst("Content-Type"));
          rawBodyRef.set(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
          byte[] ok =
              "{\"code\":200,\"data\":{\"collectionId\":\"col_new\",\"results\":{\"insertLen\":3}}}"
                  .getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, ok.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(ok);
          }
        });
    server.start();
    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey("fastgpt-mp-key-123456")
            .build()) {
      DatasetsCollectionsCreateByLocalFileRes res =
          client
              .datasets()
              .collections()
              .createByLocalFile(
                  DatasetsCollectionsCreateByLocalFileParams.builder()
                      .file(
                          FileUpload.ofBytes(
                              "hello.txt",
                              "FastGPT Java SDK".getBytes(StandardCharsets.UTF_8),
                              "text/plain"))
                      .datasetId("ds_upload")
                      .parentIdNull()
                      .build());
      assertEquals("col_new", res.collectionId());
      assertTrue(contentTypeRef.get().startsWith("multipart/form-data; boundary="));
      String body = rawBodyRef.get();
      assertTrue(body.contains("name=\"file\"; filename=\"hello.txt\""), body);
      assertTrue(body.contains("FastGPT Java SDK"), body);
      assertTrue(body.contains("name=\"data\""), body);
      assertTrue(body.contains("\"datasetId\":\"ds_upload\""), body);
      assertTrue(body.contains("\"parentId\":null"), body);
    } finally {
      server.stop(0);
    }
  }

  @Test
  void nonStreamingTimeoutCoversFullResponseBodyAndOneShotStreamSkipsRetries() throws Exception {
    var serverExec = Executors.newCachedThreadPool();
    HttpServer slowServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    slowServer.setExecutor(serverExec);
    slowServer.createContext(
        "/api/core/dataset/list",
        ex -> {
          ex.getResponseHeaders().add("Content-Type", "application/json");
          ex.sendResponseHeaders(200, 0);
          try (OutputStream os = ex.getResponseBody()) {
            os.write("{\"code\":200,".getBytes(StandardCharsets.UTF_8));
            os.flush();
            try {
              Thread.sleep(900L);
            } catch (InterruptedException ignored) {
              Thread.currentThread().interrupt();
            }
            os.write("\"data\":{\"list\":[],\"total\":0}}".getBytes(StandardCharsets.UTF_8));
          } catch (IOException ignored) {
          }
        });
    AtomicInteger streamUploadAttempts = new AtomicInteger();
    AtomicInteger bytesUploadAttempts = new AtomicInteger();
    slowServer.createContext(
        "/api/core/dataset/collection/create/localFile",
        ex -> {
          String reqBody = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
          if (reqBody.contains("bytes.txt") && bytesUploadAttempts.incrementAndGet() >= 2) {
            byte[] ok =
                "{\"code\":200,\"data\":{\"collectionId\":\"col_retried\"}}"
                    .getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().add("Content-Type", "application/json");
            ex.sendResponseHeaders(200, ok.length);
            try (OutputStream os = ex.getResponseBody()) {
              os.write(ok);
            }
            return;
          }
          if (reqBody.contains("stream.txt")) {
            streamUploadAttempts.incrementAndGet();
          } else if (!reqBody.contains("bytes.txt")) {
            streamUploadAttempts.incrementAndGet();
          }
          ex.getResponseHeaders().add("Retry-After", "0");
          byte[] err = "{\"code\":503,\"message\":\"temporarily busy\"}".getBytes(StandardCharsets.UTF_8);
          ex.getResponseHeaders().add("Content-Type", "application/json");
          ex.sendResponseHeaders(503, err.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(err);
          }
        });
    slowServer.start();

    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + slowServer.getAddress().getPort())
            .apiKey("fastgpt-timeout-key-123456")
            .timeout(Duration.ofMillis(250))
            .maxRetries(2)
            .build()) {
      long startMs = System.currentTimeMillis();
      assertThrows(
          FastGPTTimeoutException.class,
          () ->
              client
                  .datasets()
                  .list(
                      DatasetsListParams.builder().build(),
                      RequestOptions.builder().maxRetries(0).build()));
      long elapsed = System.currentTimeMillis() - startMs;
      assertTrue(elapsed < 750L, "Expected timeout before body sleep completed, took " + elapsed + "ms");

      // One-shot InputStream multipart upload must close stream and never retry on 503 even when RequestOptions enables retries
      AtomicBoolean streamClosed = new AtomicBoolean(false);
      var trackedStream =
          new FilterInputStream(
              new ByteArrayInputStream("streaming-doc-bytes".getBytes(StandardCharsets.UTF_8))) {
            @Override
            public void close() throws IOException {
              streamClosed.set(true);
              super.close();
            }
          };
      assertThrows(
          FastGPTServerException.class,
          () ->
              client
                  .datasets()
                  .collections()
                  .createByLocalFile(
                      DatasetsCollectionsCreateByLocalFileParams.builder()
                          .file(FileUpload.ofStream("stream.txt", trackedStream, "text/plain"))
                          .datasetId("ds_1")
                          .build(),
                      RequestOptions.builder().maxRetries(2).build()));
      assertEquals(1, streamUploadAttempts.get());
      assertTrue(streamClosed.get());

      // Replayable byte-array multipart upload with explicit RequestOptions retries on 503 and succeeds
      DatasetsCollectionsCreateByLocalFileRes retriedUpload =
          client
              .datasets()
              .collections()
              .createByLocalFile(
                  DatasetsCollectionsCreateByLocalFileParams.builder()
                      .file(
                          FileUpload.ofBytes(
                              "bytes.txt",
                              "replayable-doc-bytes".getBytes(StandardCharsets.UTF_8),
                              "text/plain"))
                      .datasetId("ds_1")
                      .build(),
                  RequestOptions.builder().maxRetries(1).build());
      assertEquals("col_retried", retriedUpload.collectionId());
      assertEquals(2, bytesUploadAttempts.get());
    } finally {
      slowServer.stop(0);
      serverExec.shutdownNow();
    }
  }

  @Test
  void binaryJsonErrorEnvelopeMappedAndAsyncCancellationClosesUnclaimedStreams()
      throws Exception {
    CountDownLatch streamRequestArrived = new CountDownLatch(1);
    CountDownLatch releaseStreamHeaders = new CountDownLatch(1);
    AtomicInteger rawResponseCalls = new AtomicInteger();

    var serverExec = Executors.newCachedThreadPool();
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.setExecutor(serverExec);
    server.createContext(
        "/api/core/dataset/collection/batchDownload",
        ex -> {
          String query = ex.getRequestURI().getRawQuery();
          if (query != null && query.contains("json_error")) {
            byte[] err =
                ("{\"code\":409,\"statusText\":\"chatIsGenerating\",\"message\":\"Export conflict\","
                        + "\"data\":{\"reusePreviousAi\":true,\"responseChatItemId\":\"job-1\"}}")
                    .getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().add("Content-Type", "application/json");
            ex.sendResponseHeaders(200, err.length);
            try (OutputStream os = ex.getResponseBody()) {
              os.write(err);
            }
            return;
          }
          byte[] jsonAttachment = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
          ex.getResponseHeaders().add("Content-Type", "application/json");
          ex.getResponseHeaders().add("Content-Disposition", "attachment; filename=\"data.json\"");
          ex.sendResponseHeaders(200, jsonAttachment.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(jsonAttachment);
          }
        });
    server.createContext(
        "/api/v2/chat/completions",
        ex -> {
          streamRequestArrived.countDown();
          try {
            releaseStreamHeaders.await(3, TimeUnit.SECONDS);
          } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
          }
          ex.getResponseHeaders().add("Content-Type", "text/event-stream");
          ex.sendResponseHeaders(200, 0);
          try (OutputStream os = ex.getResponseBody()) {
            os.write("data: [DONE]\n\n".getBytes(StandardCharsets.UTF_8));
          } catch (IOException ignored) {
          }
        });
    server.start();

    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey("fastgpt-bin-async-key-123456")
            .build()) {
      // HTTP 200 application/json without attachment -> mapped error
      FastGPTConflictException binErr =
          assertThrows(
              FastGPTConflictException.class,
              () ->
                  client
                      .datasets()
                      .collections()
                      .batchDownload(
                          DatasetsCollectionsBatchDownloadParams.builder()
                              .ticket("json_error")
                              .build()));
      assertTrue(binErr.chatGeneratingConflict().isPresent());

      // HTTP 200 application/json WITH attachment -> normal BinaryStream
      try (BinaryStream jsonFile =
          client
              .datasets()
              .collections()
              .batchDownload(
                  DatasetsCollectionsBatchDownloadParams.builder().ticket("attachment_ok").build())) {
        assertEquals("{\"ok\":true}", new String(jsonFile.bytes(), StandardCharsets.UTF_8));
      }

      // Async SSE cancel(true) while headers are held must not emit onRawResponse
      try (FastGPTAsyncClient async = client.async()) {
        CompletableFuture<ChatStream> pending =
            async
                .chat()
                .completionsV2Stream(
                    ChatCompletionsV2Params.builder()
                        .messages(List.of(ChatMessage.user("cancel_me")))
                        .build(),
                    RequestOptions.builder()
                        .onRawResponse(raw -> rawResponseCalls.incrementAndGet())
                        .build());
        assertTrue(streamRequestArrived.await(2, TimeUnit.SECONDS));
        assertTrue(pending.cancel(true));
        releaseStreamHeaders.countDown();
        Thread.sleep(100L);
        assertEquals(0, rawResponseCalls.get());
      }
    } finally {
      releaseStreamHeaders.countDown();
      server.stop(0);
      serverExec.shutdownNow();
    }
  }

  @Test
  void sseRetrySkipsSlow503BodyAndSingleShotHandshakeEnforcesSharedDeadline() throws Exception {
    AtomicInteger sseAttempts = new AtomicInteger();
    var serverExec = Executors.newCachedThreadPool();
    HttpServer sseServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    sseServer.setExecutor(serverExec);
    sseServer.createContext(
        "/api/v2/chat/completions",
        ex -> {
          int attempt = sseAttempts.incrementAndGet();
          ex.getRequestBody().readAllBytes();
          if (attempt == 1) {
            ex.getResponseHeaders().add("Retry-After", "0");
            ex.getResponseHeaders().add("Content-Type", "text/plain");
            ex.sendResponseHeaders(503, 0);
            try (OutputStream os = ex.getResponseBody()) {
              os.write("slow-503-".getBytes(StandardCharsets.UTF_8));
              os.flush();
              try {
                Thread.sleep(1_500L);
              } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
              }
              os.write("end".getBytes(StandardCharsets.UTF_8));
            } catch (IOException ignored) {
            }
            return;
          }
          ex.getResponseHeaders().add("Content-Type", "text/event-stream");
          ex.sendResponseHeaders(200, 0);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(
                ("data: {\"choices\":[{\"delta\":{\"content\":\"ok-after-retry\"}}]}\n\n"
                        + "data: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8));
          }
        });
    sseServer.start();

    try (FastGPTClient sseClient =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + sseServer.getAddress().getPort())
            .apiKey("fastgpt-sse-retry-key-123456")
            .build()) {
      long startMs = System.currentTimeMillis();
      try (ChatStream stream =
          sseClient
              .chat()
              .completionsV2Stream(
                  ChatCompletionsV2Params.builder()
                      .messages(List.of(ChatMessage.user("retry")))
                      .build(),
                  RequestOptions.builder()
                      .maxRetries(1)
                      .timeout(Duration.ofMillis(350))
                      .build())) {
        assertEquals("ok-after-retry", stream.finalResult().text());
      }
      long elapsedMs = System.currentTimeMillis() - startMs;
      assertEquals(2, sseAttempts.get());
      assertTrue(
          elapsedMs < 900L,
          "Expected SSE retry to close 503 immediately without waiting 1.5s body, took " + elapsedMs + "ms");
    } finally {
      sseServer.stop(0);
    }

    // Raw TCP ServerSocket to verify shared handshake deadline across trickled headers vs slow body
    try (ServerSocket rawTcpServer = new ServerSocket(0)) {
      Thread acceptLoop =
          new Thread(
              () -> {
                for (int conn = 0; conn < 2; conn++) {
                  final int index = conn;
                  try {
                    Socket sock = rawTcpServer.accept();
                    serverExec.submit(
                        () -> {
                          try (sock) {
                            byte[] buf = new byte[1024];
                            sock.getInputStream().read(buf);
                            OutputStream os = sock.getOutputStream();
                            if (index == 0) {
                              // Trickle headers 200ms apart (total > 1000ms), never hitting single read timeout > 250ms
                              String[] lines = {
                                "HTTP/1.1 200 OK\r\n",
                                "Content-Type: application/zip\r\n",
                                "X-Hdr-1: a\r\n",
                                "X-Hdr-2: b\r\n",
                                "X-Hdr-3: c\r\n",
                                "X-Hdr-4: d\r\n"
                              };
                              for (String l : lines) {
                                os.write(l.getBytes(StandardCharsets.US_ASCII));
                                os.flush();
                                Thread.sleep(200L);
                              }
                              os.write("\r\nPK".getBytes(StandardCharsets.US_ASCII));
                              os.flush();
                            } else {
                              // Fast headers, slow binary body exceeding handshake timeout
                              os.write(
                                  ("HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\n"
                                          + "Content-Length: 6\r\n\r\n")
                                      .getBytes(StandardCharsets.US_ASCII));
                              os.flush();
                              os.write("PK".getBytes(StandardCharsets.US_ASCII));
                              os.flush();
                              Thread.sleep(320L);
                              os.write("ZIP!".getBytes(StandardCharsets.US_ASCII));
                              os.flush();
                            }
                          } catch (Exception ignored) {
                          }
                        });
                  } catch (IOException ignored) {
                  }
                }
              },
              "raw-handshake-server");
      acceptLoop.setDaemon(true);
      acceptLoop.start();

      try (FastGPTClient tcpClient =
          FastGPTClient.builder()
              .baseUrl("http://127.0.0.1:" + rawTcpServer.getLocalPort())
              .apiKey("fastgpt-raw-handshake-key-123456")
              .build()) {
        long trickledStartMs = System.currentTimeMillis();
        assertThrows(
            FastGPTTimeoutException.class,
            () ->
                tcpClient
                    .datasets()
                    .collections()
                    .batchDownload(
                        DatasetsCollectionsBatchDownloadParams.builder().ticket("slow_hdr").build(),
                        RequestOptions.builder()
                            .maxRetries(0)
                            .timeout(Duration.ofMillis(450))
                            .build()));
        long trickledElapsedMs = System.currentTimeMillis() - trickledStartMs;
        assertTrue(
            trickledElapsedMs < 850L,
            "Expected trickled headers to time out under shared 450ms deadline, took "
                + trickledElapsedMs
                + "ms");

        // Fast handshake + slow body (> 200ms handshake timeout) must succeed because clearReadTimeout runs
        try (BinaryStream okZip =
            tcpClient
                .datasets()
                .collections()
                .batchDownload(
                    DatasetsCollectionsBatchDownloadParams.builder().ticket("slow_body").build(),
                    RequestOptions.builder()
                        .maxRetries(0)
                        .timeout(Duration.ofMillis(200))
                        .build())) {
          assertEquals("PKZIP!", new String(okZip.bytes(), StandardCharsets.US_ASCII));
        }
      }
    } finally {
      serverExec.shutdownNow();
    }
  }
}
