package cn.fastgpt.sdk.sse;

import cn.fastgpt.sdk.interactive.InteractivePayload;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Aggregated result snapshot accumulated over a completed {@link ChatStream}.
 */
public record ChatStreamFinalResult(
    String text,
    String reasoningText,
    String chatTitle,
    double durationSeconds,
    boolean hasDuration,
    InteractivePayload interactive,
    JsonNode rawInteractive,
    Map<String, Object> variables,
    List<Map<String, Object>> nodeResponses,
    List<Object> quotes) {

  public ChatStreamFinalResult {
    text = text == null ? "" : text;
    reasoningText = reasoningText == null ? "" : reasoningText;
    chatTitle = chatTitle == null ? "" : chatTitle;
    variables =
        variables == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(variables));
    nodeResponses =
        nodeResponses == null
            ? List.of()
            : Collections.unmodifiableList(new ArrayList<>(nodeResponses));
    quotes = quotes == null ? List.of() : Collections.unmodifiableList(new ArrayList<>(quotes));
  }
}
