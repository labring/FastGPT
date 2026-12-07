package cn.fastgpt.sdk;

import static org.junit.jupiter.api.Assertions.*;

import cn.fastgpt.sdk.generated.models.AppsLogsListUsersParams;
import cn.fastgpt.sdk.generated.models.AppsLogsSearchParams;
import cn.fastgpt.sdk.interactive.InteractivePayload;
import cn.fastgpt.sdk.interactive.InteractiveType;
import cn.fastgpt.sdk.interactive.ReplyUserFormParams;
import cn.fastgpt.sdk.interactive.ReplyUserSelectParams;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;
import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.Test;

class InteractiveAndPaginationTest {

  @Test
  void interactiveUnwrapDegradationAndReplyHelpers() throws Exception {
    InteractivePayload nested =
        InteractivePayload.parse(
            Map.of(
                "type",
                "childrenInteractive",
                "params",
                Map.of(
                    "childrenResponse",
                    Map.of(
                        "type",
                        "userSelect",
                        "params",
                        Map.of(
                            "description",
                            "Select option",
                            "userSelectOptions",
                            List.of(Map.of("key", "k1", "value", "Approve")))))));
    assertNotNull(nested);
    assertEquals(InteractiveType.CHILDREN_INTERACTIVE, nested.type());
    InteractivePayload innermost = nested.unwrap();
    assertTrue(innermost.isUserSelect());
    assertEquals("Approve", innermost.userSelect().userSelectOptions().get(0).value());

    InteractivePayload unknown =
        InteractivePayload.parse(Map.of("type", "futureNodePause", "params", Map.of("x", 1)));
    assertNotNull(unknown);
    assertEquals(InteractiveType.UNKNOWN, unknown.type());
    assertEquals("futureNodePause", unknown.rawType());

    List<String> postedBodies = new CopyOnWriteArrayList<>();
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/v2/chat/completions",
        ex -> {
          postedBodies.add(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
          byte[] ok =
              "{\"id\":\"c1\",\"model\":\"m\",\"choices\":[{\"index\":0,\"finish_reason\":\"stop\",\"message\":{\"role\":\"assistant\",\"content\":\"Resumed\"}}]}"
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
            .apiKey("fastgpt-interactive-key-123456")
            .build()) {
      var r1 =
          client
              .chat()
              .interactive()
              .replyUserSelect(
                  ReplyUserSelectParams.builder().chatId("chat_1").value("Approve").build());
      assertEquals("Resumed", r1.choices().get(0).message().content().text());

      client
          .chat()
          .interactive()
          .replyUserForm(
              ReplyUserFormParams.builder()
                  .chatId("chat_1")
                  .values(Map.of("name", "Alice"))
                  .build());

      assertTrue(postedBodies.get(0).contains("\"content\":\"Approve\""));
      assertTrue(postedBodies.get(0).contains("\"stream\":false"));
      assertTrue(postedBodies.get(1).contains("\\\"name\\\":\\\"Alice\\\""));
    } finally {
      server.stop(0);
    }
  }

  @Test
  void autoPagerResolvesOffsetPrecedenceAndSupportsCursorPagination() throws Exception {
    assertEquals(0, AutoPager.resolveInitialOffset(0, 5, 10));
    assertEquals(15, AutoPager.resolveInitialOffset(null, 4, 5));

    List<String> cursorBodies = new CopyOnWriteArrayList<>();
    List<String> offsetBodies = new CopyOnWriteArrayList<>();

    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/core/app/logs/search",
        ex -> {
          String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
          cursorBodies.add(body);
          byte[] resp =
              (!body.contains("\"cursor\""))
                  ? "{\"code\":200,\"data\":{\"list\":[{\"_id\":\"log1\",\"chatId\":\"c1\",\"time\":\"t1\",\"title\":\"A\",\"source\":\"api\",\"customFeedbacksCount\":0,\"markCount\":0,\"errorCount\":0,\"messageCount\":1}],\"nextCursor\":{\"timestamp\":1700000000000,\"id\":\"log1\"}}}"
                      .getBytes(StandardCharsets.UTF_8)
                  : "{\"code\":200,\"data\":{\"list\":[{\"_id\":\"log2\",\"chatId\":\"c2\",\"time\":\"t2\",\"title\":\"B\",\"source\":\"api\",\"customFeedbacksCount\":0,\"markCount\":0,\"errorCount\":0,\"messageCount\":2}],\"nextCursor\":null}}"
                      .getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, resp.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(resp);
          }
        });
    server.createContext(
        "/api/core/app/logs/getUsers",
        ex -> {
          String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
          offsetBodies.add(body);
          byte[] resp =
              body.contains("\"offset\":2")
                  ? "{\"code\":200,\"data\":{\"list\":[{\"outLinkUid\":\"u3\",\"name\":\"Carol\",\"count\":1}],\"total\":3}}"
                      .getBytes(StandardCharsets.UTF_8)
                  : "{\"code\":200,\"data\":{\"list\":[{\"outLinkUid\":\"u1\",\"name\":\"Alice\",\"count\":2},{\"outLinkUid\":\"u2\",\"name\":\"Bob\",\"count\":1}],\"total\":3}}"
                      .getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, resp.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(resp);
          }
        });
    server.start();

    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey("fastgpt-pager-key-123456")
            .build()) {
      var logs =
          client
              .apps()
              .logs()
              .searchAutoPaging(
                  AppsLogsSearchParams.builder()
                      .dateStart("2026-01-01")
                      .dateEnd("2026-01-02")
                      .build())
              .collect();
      assertEquals(2, logs.size());
      assertEquals("log1", logs.get(0).id_());
      assertEquals("log2", logs.get(1).id_());
      assertTrue(cursorBodies.get(1).contains("1700000000000"));

      var users =
          client
              .apps()
              .logs()
              .listUsersAutoPaging(
                  AppsLogsListUsersParams.builder()
                      .dateStart("2026-01-01")
                      .dateEnd("2026-01-02")
                      .pageSize(2)
                      .build(),
                  PagerOptions.builder().maxItems(2).build())
              .collect();
      assertEquals(2, users.size());
      assertEquals(1, offsetBodies.size());
    } finally {
      server.stop(0);
    }
  }

  @Test
  void defaultPageSizeAndServerCappedPagesContinueUntilTotalReached() throws Exception {
    List<String> capturedBodies = new CopyOnWriteArrayList<>();
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/core/app/logs/getUsers",
        ex -> {
          String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
          capturedBodies.add(body);
          byte[] resp;
          if (body.contains("\"pageNum\":2") && body.contains("\"pageSize\":1000")) {
            // Server caps requested pageSize=1000 to 3 items per page, total=8
            resp =
                "{\"code\":200,\"data\":{\"list\":[{\"outLinkUid\":\"u4\",\"name\":\"U4\",\"count\":1},{\"outLinkUid\":\"u5\",\"name\":\"U5\",\"count\":1},{\"outLinkUid\":\"u6\",\"name\":\"U6\",\"count\":1}],\"total\":8}}"
                    .getBytes(StandardCharsets.UTF_8);
          } else if (body.contains("\"pageNum\":3") && body.contains("\"pageSize\":1000")) {
            resp =
                "{\"code\":200,\"data\":{\"list\":[{\"outLinkUid\":\"u7\",\"name\":\"U7\",\"count\":1},{\"outLinkUid\":\"u8\",\"name\":\"U8\",\"count\":1}],\"total\":8}}"
                    .getBytes(StandardCharsets.UTF_8);
          } else if (body.contains("\"pageNum\":2")) {
            resp =
                "{\"code\":200,\"data\":{\"list\":[{\"outLinkUid\":\"u21\",\"name\":\"P2\",\"count\":1}],\"total\":21}}"
                    .getBytes(StandardCharsets.UTF_8);
          } else if (body.contains("\"pageNum\":3")) {
            resp =
                "{\"code\":200,\"data\":{\"list\":[],\"total\":21}}"
                    .getBytes(StandardCharsets.UTF_8);
          } else if (body.contains("\"offset\":3")) {
            resp =
                "{\"code\":200,\"data\":{\"list\":[{\"outLinkUid\":\"u4\",\"name\":\"D\",\"count\":1},{\"outLinkUid\":\"u5\",\"name\":\"E\",\"count\":1}],\"total\":5}}"
                    .getBytes(StandardCharsets.UTF_8);
          } else {
            resp =
                "{\"code\":200,\"data\":{\"list\":[{\"outLinkUid\":\"u1\",\"name\":\"A\",\"count\":1},{\"outLinkUid\":\"u2\",\"name\":\"B\",\"count\":1},{\"outLinkUid\":\"u3\",\"name\":\"C\",\"count\":1}],\"total\":5}}"
                    .getBytes(StandardCharsets.UTF_8);
          }
          ex.sendResponseHeaders(200, resp.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(resp);
          }
        });
    server.start();

    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey("fastgpt-page-cap-key-123456")
            .build()) {
      // 1. Unspecified pageSize with pageNum=2 must preserve pageNum=2 and default pageSize=20
      var page2Users =
          client
              .apps()
              .logs()
              .listUsersAutoPaging(
                  AppsLogsListUsersParams.builder()
                      .dateStart("2026-01-01")
                      .dateEnd("2026-01-02")
                      .pageNum(2)
                      .build())
              .collect();
      assertEquals(1, page2Users.size());
      assertTrue(capturedBodies.get(0).contains("\"pageNum\":2"), capturedBodies.get(0));
      assertTrue(capturedBodies.get(0).contains("\"pageSize\":20"), capturedBodies.get(0));
      assertFalse(capturedBodies.get(0).contains("\"offset\""), capturedBodies.get(0));

      try (FastGPTAsyncClient async = client.async()) {
        capturedBodies.clear();
        var asyncPage2 =
            async
                .apps()
                .logs()
                .listUsersAutoPaging(
                    AppsLogsListUsersParams.builder()
                        .dateStart("2026-01-01")
                        .dateEnd("2026-01-02")
                        .pageNum(2)
                        .build())
                .collect();
        assertEquals(1, asyncPage2.size());
        assertTrue(capturedBodies.get(0).contains("\"pageNum\":2"), capturedBodies.get(0));
        assertTrue(capturedBodies.get(0).contains("\"pageSize\":20"), capturedBodies.get(0));
        assertFalse(capturedBodies.get(0).contains("\"offset\""), capturedBodies.get(0));

        // 2. pageNum=2 + pageSize=1000 against server cap=3, total=8 must deliver all 5 remaining items
        capturedBodies.clear();
        var asyncCappedPageNum =
            async
                .apps()
                .logs()
                .listUsersAutoPaging(
                    AppsLogsListUsersParams.builder()
                        .dateStart("2026-01-01")
                        .dateEnd("2026-01-02")
                        .pageNum(2)
                        .pageSize(1000)
                        .build())
                .collect();
        assertEquals(5, asyncCappedPageNum.size());
        assertEquals("u4", asyncCappedPageNum.get(0).outLinkUid());
        assertEquals("u8", asyncCappedPageNum.get(4).outLinkUid());
        assertEquals(2, capturedBodies.size());
        assertFalse(capturedBodies.get(0).contains("\"offset\""), capturedBodies.get(0));
        assertTrue(capturedBodies.get(1).contains("\"pageNum\":3"), capturedBodies.get(1));
      }

      capturedBodies.clear();
      var syncCappedPageNum =
          client
              .apps()
              .logs()
              .listUsersAutoPaging(
                  AppsLogsListUsersParams.builder()
                      .dateStart("2026-01-01")
                      .dateEnd("2026-01-02")
                      .pageNum(2)
                      .pageSize(1000)
                      .build())
              .collect();
      assertEquals(5, syncCappedPageNum.size());
      assertEquals(2, capturedBodies.size());

      // 3. Explicit offset(0) + pageNum(5) prioritizes offset(0) and omits pageNum, continuing across server cap
      capturedBodies.clear();
      var cappedOffset =
          client
              .apps()
              .logs()
              .listUsersAutoPaging(
                  AppsLogsListUsersParams.builder()
                      .dateStart("2026-01-01")
                      .dateEnd("2026-01-02")
                      .offset(0)
                      .pageNum(5)
                      .build(),
                  PagerOptions.builder().pageSize(1000).build())
              .collect();
      assertEquals(5, cappedOffset.size());
      assertTrue(capturedBodies.get(0).contains("\"offset\":0"), capturedBodies.get(0));
      assertFalse(capturedBodies.get(0).contains("\"pageNum\""), capturedBodies.get(0));
    } finally {
      server.stop(0);
    }
  }
}
