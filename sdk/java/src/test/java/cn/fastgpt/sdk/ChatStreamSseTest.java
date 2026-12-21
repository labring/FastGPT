package cn.fastgpt.sdk;

import static org.junit.jupiter.api.Assertions.*;

import cn.fastgpt.sdk.errors.FastGPTBadRequestException;
import cn.fastgpt.sdk.errors.FastGPTConflictException;
import cn.fastgpt.sdk.errors.FastGPTException;
import cn.fastgpt.sdk.errors.FastGPTNetworkException;
import cn.fastgpt.sdk.errors.FastGPTServerException;
import cn.fastgpt.sdk.generated.models.ChatCompletionsV2Params;
import cn.fastgpt.sdk.generated.models.ChatMessage;
import cn.fastgpt.sdk.interactive.ChatInteractiveHelper;
import cn.fastgpt.sdk.interactive.InteractivePayload;
import cn.fastgpt.sdk.interactive.InteractiveType;
import cn.fastgpt.sdk.sse.ChatSseEvent;
import cn.fastgpt.sdk.sse.ChatStream;
import cn.fastgpt.sdk.sse.ChatStreamFinalResult;
import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

class ChatStreamSseTest {

  @Test
  void parsesChunkedUtf8CrlfResumePhaseReasoningInteractiveAndAggregatesResult()
      throws Exception {
    String ssePayload =
        ": keep-alive\r\n\r\n"
            + "event: resumePhase\r"
            + "data: catchup\r\n\r\n"
            + "event: fastAnswer\n"
            + "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"思考\",\"content\":\"你好\"}}]}\n\n"
            + "event: answer\r\n"
            + "data: {\"choices\":[{\"delta\":{\"content\":\"FastGPT🚀\"}}]}\r\n\r\n"
            + "event: chatTitle\n"
            + "data: {\"title\":\"Java 测试\"}\n\n"
            + "event: workflowDuration\n"
            + "data: 1.75\n\n"
            + "event: updateVariables\n"
            + "data: {\"step\":2}\n\n"
            + "event: flowNodeResponse\n"
            + "data: {\"nodeId\":\"n1\",\"quoteList\":[{\"id\":\"q1\"}]}\n\n"
            + "event: interactive\n"
            + "data: {\"type\":\"userSelect\",\"params\":{\"description\":\"Pick one\",\"userSelectOptions\":[{\"key\":\"a\",\"value\":\"Alpha\"}]}}\n\n"
            + "data: [DONE]\n\n";

    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/v2/chat/completions",
        ex -> {
          ex.getResponseHeaders().add("Content-Type", "text/event-stream; charset=utf-8");
          ex.sendResponseHeaders(200, 0);
          byte[] raw = ssePayload.getBytes(StandardCharsets.UTF_8);
          try (OutputStream os = ex.getResponseBody()) {
            // Write in 3-byte chunks to split multi-byte UTF-8 characters across reads
            for (int i = 0; i < raw.length; i += 3) {
              os.write(raw, i, Math.min(3, raw.length - i));
              os.flush();
            }
          }
        });
    server.start();

    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey("fastgpt-sse-test-key-123456")
            .build()) {
      try (ChatStream stream =
          client
              .chat()
              .completionsV2Stream(
                  ChatCompletionsV2Params.builder()
                      .chatId("chat_1")
                      .messages(List.of(ChatMessage.user("hi")))
                      .build())) {

        List<ChatSseEvent> collected = new ArrayList<>();
        for (ChatSseEvent ev : stream) {
          collected.add(ev);
        }

        assertInstanceOf(ChatSseEvent.ResumePhase.class, collected.get(0));
        assertEquals("catchup", ((ChatSseEvent.ResumePhase) collected.get(0)).phase());
        assertInstanceOf(ChatSseEvent.Answer.class, collected.get(1));
        assertTrue(((ChatSseEvent.Answer) collected.get(1)).fast());

        ChatStreamFinalResult finalResult = stream.finalResult();
        assertEquals("你好FastGPT🚀", finalResult.text());
        assertEquals("思考", finalResult.reasoningText());
        assertEquals("Java 测试", finalResult.chatTitle());
        assertTrue(finalResult.hasDuration());
        assertEquals(1.75, finalResult.durationSeconds(), 0.001);
        assertEquals(2, ((Number) finalResult.variables().get("step")).intValue());
        assertEquals(1, finalResult.quotes().size());
        assertNotNull(finalResult.interactive());
        assertEquals(InteractiveType.USER_SELECT, finalResult.interactive().type());
      }
    } finally {
      server.stop(0);
    }
  }

  @Test
  void streamErrorAndTruncatedStreamWithoutDoneThrowTypedExceptions() throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/v2/chat/completions",
        ex -> {
          String reqBody = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
          ex.getResponseHeaders().add("Content-Type", "text/event-stream");
          ex.sendResponseHeaders(200, 0);
          String payload =
              reqBody.contains("mid_err")
                  ? "event: error\ndata: {\"httpStatus\":400,\"code\":400,\"statusText\":\"BAD_VAR\",\"message\":\"Bad var\"}\n\ndata: [DONE]\n\n"
                  : "event: answer\ndata: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n";
          try (OutputStream os = ex.getResponseBody()) {
            os.write(payload.getBytes(StandardCharsets.UTF_8));
          }
        });
    server.start();

    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey("fastgpt-sse-err-key-123456")
            .build()) {
      // Mid-stream error event maps to FastGPTBadRequestException
      try (ChatStream errStream =
          client
              .chat()
              .completionsV2Stream(
                  ChatCompletionsV2Params.builder()
                      .messages(List.of(ChatMessage.user("mid_err")))
                      .build())) {
        assertThrows(FastGPTBadRequestException.class, errStream::text);
      }

      // Truncated stream without [DONE] raises FastGPTNetworkException
      try (ChatStream truncated =
          client
              .chat()
              .completionsV2Stream(
                  ChatCompletionsV2Params.builder()
                      .messages(List.of(ChatMessage.user("truncate")))
                      .build())) {
        assertThrows(FastGPTNetworkException.class, truncated::finalResult);
      }

      // Exclusive ownership prevents mixing active iterator and finalResult()
      try (ChatStream owned =
          client
              .chat()
              .completionsV2Stream(
                  ChatCompletionsV2Params.builder()
                      .messages(List.of(ChatMessage.user("mid_err")))
                      .build())) {
        var it = owned.iterator();
        assertTrue(it.hasNext());
        assertThrows(IllegalStateException.class, owned::finalResult);
      }
    } finally {
      server.stop(0);
    }
  }

  @Test
  void explicitNullVariablesSurviveBothDirectionsAndJsonHandshakeErrorIsMapped() throws Exception {
    AtomicReference<String> capturedRequest = new AtomicReference<>();
    AtomicReference<FastGPTException> hookCaptured = new AtomicReference<>();

    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/v2/chat/completions",
        ex -> {
          String reqBody = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
          capturedRequest.set(reqBody);
          if (reqBody.contains("handshake_conflict")) {
            byte[] jsonErr =
                ("{\"code\":409,\"statusText\":\"chatIsGenerating\",\"message\":\"Turn generating\","
                        + "\"data\":{\"reusePreviousAi\":true,\"responseChatItemId\":\"ai-turn-99\"}}")
                    .getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().add("Content-Type", "application/json");
            ex.sendResponseHeaders(200, jsonErr.length);
            try (OutputStream os = ex.getResponseBody()) {
              os.write(jsonErr);
            }
            return;
          }
          String sse =
              "event: updateVariables\n"
                  + "data: {\"choice\":null,\"step\":2}\n\n"
                  + "event: answer\n"
                  + "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n"
                  + "data: [DONE]\n\n";
          ex.getResponseHeaders().add("Content-Type", "text/event-stream");
          byte[] out = sse.getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, out.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(out);
          }
        });
    server.start();

    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey("fastgpt-null-vars-key-123456")
            .hooks(FastGPTHooks.builder().onError(ctx -> hookCaptured.set(ctx.error())).build())
            .build()) {
      Map<String, Object> vars = new LinkedHashMap<>();
      vars.put("choice", null);
      vars.put("keep", "yes");

      try (ChatStream stream =
          client
              .chat()
              .completionsV2Stream(
                  ChatCompletionsV2Params.builder()
                      .variables(vars)
                      .messages(List.of(ChatMessage.user("null_vars")))
                      .build())) {
        ChatStreamFinalResult finalResult = stream.finalResult();
        assertTrue(capturedRequest.get().contains("\"choice\":null"), capturedRequest.get());
        assertTrue(finalResult.variables().containsKey("choice"));
        assertNull(finalResult.variables().get("choice"));
        assertEquals(2, ((Number) finalResult.variables().get("step")).intValue());
      }

      // HTTP 200 JSON handshake error preserves 409 conflict data for caller but strips data in hook
      FastGPTConflictException err =
          assertThrows(
              FastGPTConflictException.class,
              () ->
                  client
                      .chat()
                      .completionsV2Stream(
                          ChatCompletionsV2Params.builder()
                              .messages(List.of(ChatMessage.user("handshake_conflict")))
                              .build()));
      assertTrue(err.chatGeneratingConflict().isPresent());
      assertEquals("ai-turn-99", err.chatGeneratingConflict().get().responseChatItemId());
      assertTrue(err.chatGeneratingConflict().get().reusePreviousAi());
      assertNotNull(hookCaptured.get());
      assertInstanceOf(FastGPTConflictException.class, hookCaptured.get());
      assertTrue(hookCaptured.get().data().isEmpty());
    } finally {
      server.stop(0);
    }
  }

  @Test
  void tracksParallelInteractiveCardsByInterruptIdAndPrioritizesPendingInExtract()
      throws Exception {
    String nonStreamMixed =
        "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":["
            + "{\"interactive\":{\"type\":\"userSelect\",\"interruptId\":\"int_2\",\"status\":\"submitted\",\"params\":{\"userSelectOptions\":[{\"key\":\"b\",\"value\":\"B\"}],\"userSelectedVal\":\"B\"}}},"
            + "{\"interactive\":{\"type\":\"userSelect\",\"interruptId\":\"int_1\",\"status\":\"pending\",\"params\":{\"userSelectOptions\":[{\"key\":\"a\",\"value\":\"A\"}]}}}"
            + "]}}]}";
    InteractivePayload extracted =
        ChatInteractiveHelper.extract(cn.fastgpt.sdk.transport.JsonCodec.readTree(nonStreamMixed));
    assertNotNull(extracted);
    assertEquals("int_1", extracted.interruptId());
    assertTrue(
        ChatInteractiveHelper.isPending(
            cn.fastgpt.sdk.transport.JsonCodec.readTree(nonStreamMixed)));

    String nonStreamWithPay =
        "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":["
            + "{\"interactive\":{\"type\":\"userSelect\",\"interruptId\":\"int_1\",\"status\":\"pending\",\"params\":{\"userSelectOptions\":[{\"key\":\"a\",\"value\":\"A\"}]}}},"
            + "{\"interactive\":{\"type\":\"paymentPause\",\"interruptId\":\"int_pay\",\"status\":\"pending\",\"params\":{\"description\":\"Insufficient balance\"}}}"
            + "]}}]}";
    InteractivePayload extractedPay =
        ChatInteractiveHelper.extract(cn.fastgpt.sdk.transport.JsonCodec.readTree(nonStreamWithPay));
    assertNotNull(extractedPay);
    assertEquals(cn.fastgpt.sdk.interactive.InteractiveType.PAYMENT_PAUSE, extractedPay.type());
    assertEquals("int_pay", extractedPay.interruptId());

    String nonStreamPayDone =
        "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":["
            + "{\"interactive\":{\"type\":\"userSelect\",\"interruptId\":\"int_1\",\"status\":\"pending\",\"params\":{\"userSelectOptions\":[{\"key\":\"a\",\"value\":\"A\"}]}}},"
            + "{\"interactive\":{\"type\":\"paymentPause\",\"interruptId\":\"int_pay\",\"status\":\"submitted\",\"params\":{\"description\":\"Insufficient balance\"}}}"
            + "]}}]}";
    InteractivePayload extractedFallback =
        ChatInteractiveHelper.extract(cn.fastgpt.sdk.transport.JsonCodec.readTree(nonStreamPayDone));
    assertNotNull(extractedFallback);
    assertEquals("int_1", extractedFallback.interruptId());
    assertTrue(
        ChatInteractiveHelper.isPending(
            cn.fastgpt.sdk.transport.JsonCodec.readTree(nonStreamPayDone)));

    String ssePayload =
        "event: interactive\n"
            + "data: {\"interactive\":{\"type\":\"userSelect\",\"interruptId\":\"int_1\",\"status\":\"pending\",\"params\":{\"userSelectOptions\":[{\"key\":\"a\",\"value\":\"A\"}]}}}\n\n"
            + "event: interactive\n"
            + "data: {\"interactive\":{\"type\":\"userSelect\",\"interruptId\":\"int_2\",\"status\":\"pending\",\"params\":{\"userSelectOptions\":[{\"key\":\"b\",\"value\":\"B\"}]}}}\n\n"
            + "event: interactive\n"
            + "data: {\"interactive\":{\"type\":\"userSelect\",\"interruptId\":\"int_2\",\"status\":\"submitted\",\"params\":{\"userSelectOptions\":[{\"key\":\"b\",\"value\":\"B\"}],\"userSelectedVal\":\"B\"}}}\n\n"
            + "data: [DONE]\n\n";
    String payTakeoverSse =
        "event: interactive\n"
            + "data: {\"interactive\":{\"type\":\"userSelect\",\"interruptId\":\"int_1\",\"status\":\"pending\",\"params\":{\"userSelectOptions\":[{\"key\":\"a\",\"value\":\"A\"}]}}}\n\n"
            + "event: interactive\n"
            + "data: {\"interactive\":{\"type\":\"paymentPause\",\"interruptId\":\"int_pay\",\"status\":\"pending\",\"params\":{\"description\":\"Insufficient balance\"}}}\n\n"
            + "data: [DONE]\n\n";
    String payResolvedSse =
        "event: interactive\n"
            + "data: {\"interactive\":{\"type\":\"userSelect\",\"interruptId\":\"int_1\",\"status\":\"pending\",\"params\":{\"userSelectOptions\":[{\"key\":\"a\",\"value\":\"A\"}]}}}\n\n"
            + "event: interactive\n"
            + "data: {\"interactive\":{\"type\":\"paymentPause\",\"interruptId\":\"int_pay\",\"status\":\"pending\",\"params\":{\"description\":\"Insufficient balance\"}}}\n\n"
            + "event: interactive\n"
            + "data: {\"interactive\":{\"type\":\"paymentPause\",\"interruptId\":\"int_pay\",\"status\":\"submitted\",\"params\":{\"description\":\"Insufficient balance\"}}}\n\n"
            + "data: [DONE]\n\n";

    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/v2/chat/completions",
        ex -> {
          String reqBody = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
          String body =
              reqBody.contains("pay_takeover")
                  ? payTakeoverSse
                  : reqBody.contains("pay_resolved") ? payResolvedSse : ssePayload;
          byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
          ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
          ex.sendResponseHeaders(200, bytes.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
          }
        });
    server.start();
    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
            .apiKey("fastgpt-parallel-sse-key-123456")
            .build()) {
      try (ChatStream stream =
          client
              .chat()
              .completionsV2Stream(
                  ChatCompletionsV2Params.builder()
                      .messages(List.of(ChatMessage.user("parallel")))
                      .build())) {
        ChatStreamFinalResult finalResult = stream.finalResult();
        assertNotNull(finalResult.interactive());
        assertEquals("int_1", finalResult.interactive().interruptId());
        assertTrue(ChatInteractiveHelper.isPending(finalResult));
      }
      try (ChatStream stream =
          client
              .chat()
              .completionsV2Stream(
                  ChatCompletionsV2Params.builder()
                      .messages(List.of(ChatMessage.user("pay_takeover")))
                      .build())) {
        ChatStreamFinalResult finalResult = stream.finalResult();
        assertNotNull(finalResult.interactive());
        assertEquals(
            cn.fastgpt.sdk.interactive.InteractiveType.PAYMENT_PAUSE,
            finalResult.interactive().type());
        assertEquals("int_pay", finalResult.interactive().interruptId());
        assertTrue(ChatInteractiveHelper.isPending(finalResult));
      }
      try (ChatStream stream =
          client
              .chat()
              .completionsV2Stream(
                  ChatCompletionsV2Params.builder()
                      .messages(List.of(ChatMessage.user("pay_resolved")))
                      .build())) {
        ChatStreamFinalResult finalResult = stream.finalResult();
        assertNotNull(finalResult.interactive());
        assertEquals("int_1", finalResult.interactive().interruptId());
        assertTrue(ChatInteractiveHelper.isPending(finalResult));
      }
    } finally {
      server.stop(0);
    }
  }
}
