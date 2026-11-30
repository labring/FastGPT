package cn.fastgpt.sdk;

import static org.junit.jupiter.api.Assertions.*;

import cn.fastgpt.sdk.errors.FastGPTAuthException;
import cn.fastgpt.sdk.errors.FastGPTBadRequestException;
import cn.fastgpt.sdk.errors.FastGPTException;
import cn.fastgpt.sdk.errors.FastGPTNetworkException;
import cn.fastgpt.sdk.errors.FastGPTServerException;
import cn.fastgpt.sdk.generated.models.ChatHistoriesListParams;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsBatchDownloadParams;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsCreateByLocalFileParams;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsCreateByLocalFileRes;
import cn.fastgpt.sdk.generated.models.DatasetsListParams;
import cn.fastgpt.sdk.generated.models.DatasetsListRes;
import cn.fastgpt.sdk.generated.models.ModelsListRes;
import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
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
}
