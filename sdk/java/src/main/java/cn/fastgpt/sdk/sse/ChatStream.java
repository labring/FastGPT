package cn.fastgpt.sdk.sse;

import cn.fastgpt.sdk.RawResponse;
import cn.fastgpt.sdk.errors.ErrorMapper;
import cn.fastgpt.sdk.errors.FastGPTAbortedException;
import cn.fastgpt.sdk.errors.FastGPTException;
import cn.fastgpt.sdk.errors.FastGPTNetworkException;
import cn.fastgpt.sdk.errors.SecretRedactor;
import cn.fastgpt.sdk.interactive.InteractivePayload;
import cn.fastgpt.sdk.interactive.InteractiveType;
import cn.fastgpt.sdk.transport.JsonCodec;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.TextNode;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.NoSuchElementException;
import java.util.Spliterator;
import java.util.Spliterators;
import java.util.concurrent.locks.ReentrantLock;
import java.util.stream.Stream;
import java.util.stream.StreamSupport;

/**
 * Streaming Server-Sent Events consumer for FastGPT chat completions.
 * Supports typed incremental iteration, cancellation via {@link #abort()},
 * and post-stream result aggregation ({@link #finalResult()}, {@link #text()}).
 */
public final class ChatStream implements Iterable<ChatSseEvent>, AutoCloseable {
  public enum State {
    PENDING,
    COMPLETED,
    FAILED,
    ABORTED
  }

  private enum Owner {
    NONE,
    ITERATOR,
    FINAL
  }

  private final RawResponse rawResponse;
  private final boolean requireDone;
  private final List<String> extraSecrets;
  private final SseFrameReader reader;
  private final InputStream bodyStream;
  private final Runnable cancelTransport;

  private final ReentrantLock stateLock = new ReentrantLock();
  private final ReentrantLock readLock = new ReentrantLock();

  private State state = State.PENDING;
  private Owner owner = Owner.NONE;
  private boolean receivedDone = false;
  private FastGPTException error;
  private FastGPTException streamError;

  private final StringBuilder textBuilder = new StringBuilder();
  private final StringBuilder reasoningBuilder = new StringBuilder();
  private String chatTitle = "";
  private double durationSeconds = 0.0;
  private boolean hasDuration = false;
  private record StreamInteractiveEntry(InteractivePayload interactive, JsonNode raw) {}

  private InteractivePayload interactive;
  private JsonNode rawInteractive;
  private final Map<String, StreamInteractiveEntry> interactiveCards = new LinkedHashMap<>();
  private final Map<String, Object> variables = new LinkedHashMap<>();
  private final List<Map<String, Object>> nodeResponses = new ArrayList<>();
  private final List<Object> quotes = new ArrayList<>();

  public ChatStream(
      InputStream bodyStream,
      RawResponse rawResponse,
      boolean requireDone,
      List<String> extraSecrets,
      Runnable cancelTransport) {
    this.rawResponse = rawResponse;
    this.requireDone = requireDone;
    this.extraSecrets = extraSecrets == null ? List.of() : List.copyOf(extraSecrets);
    this.bodyStream = bodyStream;
    this.cancelTransport = cancelTransport;
    this.reader = bodyStream == null ? null : new SseFrameReader(bodyStream);
    if (bodyStream == null) {
      this.state = State.FAILED;
      this.error =
          new FastGPTNetworkException(
              "Chat stream response body is null",
              0,
              0,
              "STREAM_EMPTY",
              rawResponse == null ? "" : rawResponse.requestId(),
              rawResponse == null ? "" : rawResponse.url(),
              null,
              new EOFException("empty body"),
              this.extraSecrets);
    }
  }

  public RawResponse response() {
    return rawResponse;
  }

  public State state() {
    stateLock.lock();
    try {
      return state;
    } finally {
      stateLock.unlock();
    }
  }

  public FastGPTException error() {
    stateLock.lock();
    try {
      return error;
    } finally {
      stateLock.unlock();
    }
  }

  /**
   * Aborts active consumption and closes the underlying transport stream.
   */
  public void abort() {
    abort(null);
  }

  /**
   * Aborts active consumption with a caller-supplied cause.
   */
  public void abort(Throwable cause) {
    stateLock.lock();
    boolean needsClose = false;
    try {
      if (state == State.PENDING) {
        state = State.ABORTED;
        error =
            new FastGPTAbortedException(
                "Chat stream was aborted",
                0,
                0,
                "ABORTED",
                rawResponse == null ? "" : rawResponse.requestId(),
                rawResponse == null ? "" : rawResponse.url(),
                null,
                cause,
                extraSecrets);
        needsClose = true;
      }
    } finally {
      stateLock.unlock();
    }
    if (needsClose) {
      cleanupTransport();
    }
  }

  @Override
  public void close() {
    stateLock.lock();
    boolean wasPending;
    try {
      wasPending = (state == State.PENDING);
      if (wasPending) {
        state = State.ABORTED;
        if (error == null) {
          error =
              new FastGPTAbortedException(
                  "Chat stream was closed",
                  0,
                  0,
                  "ABORTED",
                  rawResponse == null ? "" : rawResponse.requestId(),
                  rawResponse == null ? "" : rawResponse.url(),
                  null,
                  null,
                  extraSecrets);
        }
      }
    } finally {
      stateLock.unlock();
    }
    if (wasPending) {
      cleanupTransport();
    }
  }

  @Override
  public Iterator<ChatSseEvent> iterator() {
    stateLock.lock();
    try {
      if (owner != Owner.NONE && state == State.PENDING) {
        throw new IllegalStateException(
            "ChatStream already has an active consumer; events() and finalResult() cannot be combined mid-stream");
      }
      if (owner == Owner.NONE) {
        owner = Owner.ITERATOR;
      }
    } finally {
      stateLock.unlock();
    }

    return new Iterator<>() {
      private ChatSseEvent prefetched;
      private boolean exhausted;

      @Override
      public boolean hasNext() {
        if (prefetched != null) {
          return true;
        }
        if (exhausted) {
          return false;
        }
        prefetched = readNextEvent(true);
        if (prefetched == null) {
          exhausted = true;
          return false;
        }
        return true;
      }

      @Override
      public ChatSseEvent next() {
        if (!hasNext()) {
          throw new NoSuchElementException("No more SSE events");
        }
        ChatSseEvent event = prefetched;
        prefetched = null;
        return event;
      }
    };
  }

  public Stream<ChatSseEvent> events() {
    return StreamSupport.stream(
            Spliterators.spliteratorUnknownSize(iterator(), Spliterator.ORDERED | Spliterator.NONNULL),
            false)
        .onClose(this::close);
  }

  /**
   * Drains any unconsumed events and returns the aggregated final result, throwing
   * {@link FastGPTException} if the stream failed or was aborted.
   */
  public ChatStreamFinalResult finalResult() {
    drainForFinal();
    stateLock.lock();
    try {
      if (error != null) {
        throw error;
      }
      return snapshotLocked();
    } finally {
      stateLock.unlock();
    }
  }

  /**
   * Convenience wrapper returning the aggregated assistant answer text after draining the stream.
   */
  public String text() {
    return finalResult().text();
  }

  private void drainForFinal() {
    stateLock.lock();
    try {
      if (state == State.PENDING) {
        if (owner == Owner.ITERATOR) {
          throw new IllegalStateException(
              "Cannot call finalResult()/text() concurrently while an iterator is still active");
        }
        if (owner == Owner.NONE) {
          owner = Owner.FINAL;
        }
      } else {
        return;
      }
    } finally {
      stateLock.unlock();
    }

    while (true) {
      ChatSseEvent ev = readNextEvent(false);
      if (ev == null) {
        return;
      }
    }
  }

  private ChatSseEvent readNextEvent(boolean throwOnTerminalFailure) {
    readLock.lock();
    try {
      while (true) {
        stateLock.lock();
        try {
          if (state != State.PENDING) {
            if (throwOnTerminalFailure && state == State.FAILED && error != null) {
              throw error;
            }
            return null;
          }
        } finally {
          stateLock.unlock();
        }

        SseFrameReader.RawSseFrame frame;
        try {
          frame = reader.readFrame();
        } catch (IOException readEx) {
          FastGPTException terminalError = null;
          stateLock.lock();
          try {
            if (state == State.PENDING) {
              terminalError =
                  new FastGPTNetworkException(
                      SecretRedactor.redact(
                          readEx.getMessage() == null ? "SSE stream read failed" : readEx.getMessage(),
                          extraSecrets),
                      0,
                      0,
                      "NETWORK_ERROR",
                      rawResponse == null ? "" : rawResponse.requestId(),
                      rawResponse == null ? "" : rawResponse.url(),
                      null,
                      readEx,
                      extraSecrets);
              state = State.FAILED;
              error = terminalError;
            } else {
              terminalError = error;
            }
          } finally {
            stateLock.unlock();
          }
          cleanupTransport();
          if (throwOnTerminalFailure && terminalError != null) {
            throw terminalError;
          }
          return null;
        }

        if (frame == null) {
          FastGPTException terminalError = null;
          stateLock.lock();
          try {
            if (state == State.PENDING) {
              if (streamError != null) {
                state = State.FAILED;
                error = streamError;
              } else if (requireDone && !receivedDone) {
                error =
                    new FastGPTNetworkException(
                        "Chat stream ended unexpectedly before receiving [DONE] termination frame",
                        0,
                        0,
                        "STREAM_INCOMPLETE",
                        rawResponse == null ? "" : rawResponse.requestId(),
                        rawResponse == null ? "" : rawResponse.url(),
                        null,
                        new EOFException("missing [DONE]"),
                        extraSecrets);
                state = State.FAILED;
              } else {
                state = State.COMPLETED;
              }
            }
            terminalError = error;
          } finally {
            stateLock.unlock();
          }
          cleanupTransport();
          if (throwOnTerminalFailure && terminalError != null && state == State.FAILED) {
            throw terminalError;
          }
          return null;
        }

        ParsedFrame parsed = parseFrame(frame);
        if (parsed.done) {
          stateLock.lock();
          try {
            receivedDone = true;
          } finally {
            stateLock.unlock();
          }
          continue;
        }
        if (parsed.event == null) {
          continue;
        }

        stateLock.lock();
        try {
          if (state != State.PENDING) {
            return null;
          }
          accumulateLocked(parsed.event);
        } finally {
          stateLock.unlock();
        }
        return parsed.event;
      }
    } finally {
      readLock.unlock();
    }
  }

  private void accumulateLocked(ChatSseEvent event) {
    if (event instanceof ChatSseEvent.ErrorEvent errEv) {
      if (streamError == null) {
        streamError = errEv.error();
      }
    } else if (event instanceof ChatSseEvent.Answer ans) {
      textBuilder.append(ans.textDelta());
      reasoningBuilder.append(ans.reasoningDelta());
    } else if (event instanceof ChatSseEvent.ChatTitle titleEv) {
      chatTitle = titleEv.title();
    } else if (event instanceof ChatSseEvent.WorkflowDuration durEv) {
      durationSeconds = durEv.durationSeconds();
      hasDuration = true;
    } else if (event instanceof ChatSseEvent.Interactive interactiveEv) {
      interactive = interactiveEv.interactive();
      rawInteractive = interactiveEv.value();
      InteractivePayload resolved =
          interactive != null ? interactive : InteractivePayload.parse(rawInteractive);
      String key =
          resolved != null && resolved.interruptId() != null ? resolved.interruptId().trim() : "";
      interactiveCards.put(key, new StreamInteractiveEntry(interactive, rawInteractive));
    } else if (event instanceof ChatSseEvent.UpdateVariables varsEv) {
      variables.putAll(varsEv.variables());
    } else if (event instanceof ChatSseEvent.FlowNodeResponse nodeEv) {
      nodeResponses.add(nodeEv.data());
      if (nodeEv.data().get("quoteList") instanceof List<?> q) {
        quotes.addAll(q);
      }
    } else if (event instanceof ChatSseEvent.FlowResponses batchEv) {
      for (Map<String, Object> item : batchEv.data()) {
        nodeResponses.add(item);
        if (item.get("quoteList") instanceof List<?> q) {
          quotes.addAll(q);
        }
      }
    }
  }

  private ChatStreamFinalResult snapshotLocked() {
    StreamInteractiveEntry paymentPausePending = null;
    StreamInteractiveEntry firstPending = null;
    for (StreamInteractiveEntry entry : interactiveCards.values()) {
      InteractivePayload candidate =
          entry.interactive() != null
              ? entry.interactive()
              : InteractivePayload.parse(entry.raw());
      if (candidate == null || !candidate.isPending()) continue;
      if (candidate.type() == InteractiveType.PAYMENT_PAUSE) {
        paymentPausePending = entry;
        break;
      }
      if (firstPending == null) {
        firstPending = entry;
      }
    }
    StreamInteractiveEntry chosen =
        paymentPausePending != null ? paymentPausePending : firstPending;
    InteractivePayload resolvedInteractive = chosen != null ? chosen.interactive() : interactive;
    JsonNode resolvedRawInteractive = chosen != null ? chosen.raw() : rawInteractive;
    return new ChatStreamFinalResult(
        textBuilder.toString(),
        reasoningBuilder.toString(),
        chatTitle,
        durationSeconds,
        hasDuration,
        resolvedInteractive,
        resolvedRawInteractive,
        variables,
        nodeResponses,
        quotes);
  }

  private void cleanupTransport() {
    if (cancelTransport != null) {
      try {
        cancelTransport.run();
      } catch (RuntimeException ignored) {
      }
    }
    if (bodyStream != null) {
      try {
        bodyStream.close();
      } catch (IOException ignored) {
      }
    }
  }

  private ParsedFrame parseFrame(SseFrameReader.RawSseFrame frame) {
    String trimmedData = frame.data == null ? "" : frame.data.trim();
    String eventName = frame.event == null ? "" : frame.event;
    if ("[DONE]".equals(trimmedData) || "done".equals(eventName)) {
      return new ParsedFrame(null, true);
    }
    if ("resumePhase".equals(eventName)) {
      return new ParsedFrame(new ChatSseEvent.ResumePhase(trimmedData, frame.data), false);
    }

    JsonNode payloadNode;
    try {
      payloadNode =
          frame.data == null || frame.data.isEmpty()
              ? JsonCodec.mapper().nullNode()
              : JsonCodec.readTree(frame.data);
    } catch (Exception ignored) {
      payloadNode = TextNode.valueOf(frame.data == null ? "" : frame.data);
    }

    String resolvedEvent = eventName.isEmpty() ? "message" : eventName;
    String reqId = rawResponse == null ? "" : rawResponse.requestId();
    String url = rawResponse == null ? "" : rawResponse.url();

    return switch (resolvedEvent) {
      case "message", "answer", "fastAnswer" -> {
        if (payloadNode.isObject() && payloadNode.has("error") && payloadNode.get("error").isObject()) {
          JsonNode errObj = payloadNode.get("error");
          String errMsg = nonEmpty(errObj.path("message").asText(""), "Stream error received");
          String statusText = errObj.path("type").asText("");
          FastGPTException mapped =
              ErrorMapper.mapApiError(
                  errMsg, 0, 0, statusText, reqId, url, null, null, extraSecrets);
          yield new ParsedFrame(new ChatSseEvent.ErrorEvent(mapped, payloadNode), false);
        }
        String textDelta = "";
        String reasoningDelta = "";
        JsonNode choices = payloadNode.path("choices");
        if (choices.isArray() && !choices.isEmpty()) {
          JsonNode delta = choices.get(0).path("delta");
          textDelta = delta.path("content").asText("");
          reasoningDelta = delta.path("reasoning_content").asText("");
        }
        yield new ParsedFrame(
            new ChatSseEvent.Answer(
                textDelta, reasoningDelta, "fastAnswer".equals(resolvedEvent), payloadNode),
            false);
      }
      case "error" -> {
        String errMsg = "SSE workflow execution error";
        int httpStatus = 0;
        int serverCode = 0;
        String statusText = "";
        JsonNode dataNode = null;
        if (payloadNode.isTextual() && !payloadNode.asText().isEmpty()) {
          errMsg = payloadNode.asText();
        } else if (payloadNode.isObject()) {
          errMsg =
              nonEmpty(
                  payloadNode.path("message").asText(""),
                  nonEmpty(payloadNode.path("statusText").asText(""), errMsg));
          httpStatus = payloadNode.path("httpStatus").asInt(0);
          serverCode = payloadNode.path("code").asInt(0);
          statusText = payloadNode.path("statusText").asText("");
          if (payloadNode.has("data") && !payloadNode.get("data").isNull()) {
            dataNode = payloadNode.get("data");
          }
        } else if (!trimmedData.isEmpty()) {
          errMsg = trimmedData;
        }
        FastGPTException mapped =
            ErrorMapper.mapApiError(
                SecretRedactor.redact(errMsg, extraSecrets),
                httpStatus,
                serverCode,
                statusText,
                reqId,
                url,
                dataNode,
                null,
                extraSecrets);
        yield new ParsedFrame(new ChatSseEvent.ErrorEvent(mapped, payloadNode), false);
      }
      case "flowNodeStatus" ->
          new ParsedFrame(
              new ChatSseEvent.FlowNodeStatus(
                  payloadNode.path("status").asText(""),
                  payloadNode.path("name").asText(""),
                  payloadNode),
              false);
      case "flowNodeResponse" -> {
        Map<String, Object> dataMap =
            payloadNode.isObject()
                ? JsonCodec.toMap(payloadNode)
                : Map.of("value", JsonCodec.mapper().convertValue(payloadNode, Object.class));
        yield new ParsedFrame(new ChatSseEvent.FlowNodeResponse(dataMap, payloadNode), false);
      }
      case "flowResponses" -> {
        List<Map<String, Object>> list = new ArrayList<>();
        if (payloadNode.isArray()) {
          for (JsonNode item : payloadNode) {
            if (item.isObject()) {
              list.add(JsonCodec.toMap(item));
            }
          }
        }
        yield new ParsedFrame(new ChatSseEvent.FlowResponses(list, payloadNode), false);
      }
      case "interactive" -> {
        JsonNode valueNode =
            payloadNode.isObject() && payloadNode.has("interactive")
                ? payloadNode.get("interactive")
                : payloadNode;
        InteractivePayload interactivePayload = InteractivePayload.parse(valueNode);
        yield new ParsedFrame(
            new ChatSseEvent.Interactive(interactivePayload, valueNode, payloadNode), false);
      }
      case "toolCall" -> new ParsedFrame(new ChatSseEvent.ToolCall(payloadNode, payloadNode), false);
      case "toolParams" ->
          new ParsedFrame(new ChatSseEvent.ToolParams(payloadNode, payloadNode), false);
      case "toolResponse" ->
          new ParsedFrame(new ChatSseEvent.ToolResponse(payloadNode, payloadNode), false);
      case "chatTitle" -> {
        String title = "";
        if (payloadNode.isObject()) {
          title = payloadNode.path("title").asText("");
        } else if (payloadNode.isTextual()) {
          title = payloadNode.asText("");
        }
        yield new ParsedFrame(new ChatSseEvent.ChatTitle(title, payloadNode), false);
      }
      case "workflowDuration" -> {
        double seconds = 0.0;
        if (payloadNode.isNumber()) {
          seconds = payloadNode.asDouble();
        } else if (payloadNode.isObject() && payloadNode.path("durationSeconds").isNumber()) {
          seconds = payloadNode.path("durationSeconds").asDouble();
        } else if (payloadNode.isTextual()) {
          try {
            seconds = Double.parseDouble(payloadNode.asText().trim());
          } catch (NumberFormatException ignored) {
          }
        }
        yield new ParsedFrame(new ChatSseEvent.WorkflowDuration(seconds, payloadNode), false);
      }
      case "updateVariables" -> {
        Map<String, Object> vars =
            payloadNode.isObject() ? JsonCodec.toMap(payloadNode) : Map.of();
        yield new ParsedFrame(new ChatSseEvent.UpdateVariables(vars, payloadNode), false);
      }
      case "plan" -> new ParsedFrame(new ChatSseEvent.Plan(payloadNode, payloadNode), false);
      case "planStatus" ->
          new ParsedFrame(new ChatSseEvent.PlanStatus(payloadNode, payloadNode), false);
      case "sandboxStatus" ->
          new ParsedFrame(new ChatSseEvent.SandboxStatus(payloadNode, payloadNode), false);
      case "skillCall" ->
          new ParsedFrame(new ChatSseEvent.SkillCall(payloadNode, payloadNode), false);
      case "resumeCompleted" ->
          new ParsedFrame(new ChatSseEvent.ResumeCompleted(payloadNode, payloadNode), false);
      case "resumeUnavailable" ->
          new ParsedFrame(new ChatSseEvent.ResumeUnavailable(payloadNode, payloadNode), false);
      default ->
          new ParsedFrame(
              new ChatSseEvent.Unknown(resolvedEvent, payloadNode, payloadNode), false);
    };
  }

  private static String nonEmpty(String primary, String fallback) {
    return primary != null && !primary.isEmpty() ? primary : fallback;
  }

  private record ParsedFrame(ChatSseEvent event, boolean done) {}

  /**
   * Byte-accurate SSE line and frame reader preserving UTF-8 characters across chunk boundaries.
   */
  private static final class SseFrameReader {
    private final BufferedInputStream in;
    private boolean eof = false;

    SseFrameReader(InputStream in) {
      this.in = in instanceof BufferedInputStream bis ? bis : new BufferedInputStream(in, 8192);
    }

    RawSseFrame readFrame() throws IOException {
      String currentEvent = "";
      StringBuilder dataBuilder = new StringBuilder();
      boolean hasData = false;
      boolean hasEvent = false;

      while (true) {
        String line = readLine();
        if (line == null) {
          if (hasData || hasEvent) {
            return new RawSseFrame(currentEvent, dataBuilder.toString());
          }
          return null;
        }
        if (line.isEmpty()) {
          if (hasData || hasEvent) {
            return new RawSseFrame(currentEvent, dataBuilder.toString());
          }
          continue;
        }
        if (line.startsWith(":")) {
          continue;
        }
        int colon = line.indexOf(':');
        String field = colon >= 0 ? line.substring(0, colon) : line;
        String value = "";
        if (colon >= 0) {
          value = line.substring(colon + 1);
          if (value.startsWith(" ")) {
            value = value.substring(1);
          }
        }
        switch (field) {
          case "event" -> {
            currentEvent = value;
            hasEvent = true;
          }
          case "data" -> {
            if (hasData) {
              dataBuilder.append('\n');
            }
            dataBuilder.append(value);
            hasData = true;
          }
          default -> {}
        }
      }
    }

    private String readLine() throws IOException {
      if (eof) {
        return null;
      }
      ByteArrayOutputStream lineBytes = new ByteArrayOutputStream(128);
      int b = in.read();
      if (b == -1) {
        eof = true;
        return null;
      }
      while (b != -1) {
        if (b == '\n') {
          break;
        }
        if (b == '\r') {
          in.mark(1);
          int next = in.read();
          if (next != '\n' && next != -1) {
            in.reset();
          }
          break;
        }
        lineBytes.write(b);
        b = in.read();
      }
      if (b == -1) {
        eof = true;
      }
      return lineBytes.toString(StandardCharsets.UTF_8);
    }

    private record RawSseFrame(String event, String data) {}
  }
}
