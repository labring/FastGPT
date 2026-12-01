package cn.fastgpt.sdk.errors;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

/**
 * Base runtime exception for all FastGPT SDK API, transport, timeout, and cancellation errors.
 */
public class FastGPTException extends RuntimeException {
  private final String baseMessage;
  private final int httpStatus;
  private final int serverCode;
  private final String statusText;
  private final String requestId;
  private final String url;
  private final JsonNode data;

  public FastGPTException(String message) {
    this(message, 0, 0, "", "", "", null, null, null);
  }

  public FastGPTException(
      String message,
      int httpStatus,
      int serverCode,
      String statusText,
      String requestId,
      String url,
      JsonNode data,
      Throwable cause,
      List<String> extraSecrets) {
    super(
        formatMessage(
            SecretRedactor.redact(message, extraSecrets),
            httpStatus,
            serverCode,
            requestId),
        SecretRedactor.sanitizeCause(cause, extraSecrets));
    this.baseMessage = SecretRedactor.redact(message == null ? "" : message, extraSecrets);
    this.httpStatus = httpStatus;
    this.serverCode = serverCode;
    this.statusText = SecretRedactor.redact(statusText == null ? "" : statusText, extraSecrets);
    this.requestId = requestId == null ? "" : requestId;
    this.url = SecretRedactor.redact(url == null ? "" : url, extraSecrets);
    this.data = data;
  }

  public String baseMessage() {
    return baseMessage;
  }

  public int httpStatus() {
    return httpStatus;
  }

  public int serverCode() {
    return serverCode;
  }

  public String statusText() {
    return statusText;
  }

  public String requestId() {
    return requestId;
  }

  public String url() {
    return url;
  }

  public Optional<JsonNode> data() {
    return Optional.ofNullable(data);
  }

  /**
   * Extracts recovery hints from {@code data} when the server rejects a concurrent turn with
   * {@code chatIsGenerating} (HTTP 409).
   */
  public Optional<ChatGeneratingConflictData> chatGeneratingConflict() {
    if (data == null || !data.isObject()) {
      return Optional.empty();
    }
    if (!"chatIsGenerating".equals(statusText) && httpStatus != 409 && serverCode != 409) {
      return Optional.empty();
    }
    String responseChatItemId = data.path("responseChatItemId").asText("");
    boolean reusePreviousAi = data.path("reusePreviousAi").asBoolean(false);
    if (responseChatItemId.isEmpty() && !reusePreviousAi) {
      return Optional.empty();
    }
    return Optional.of(new ChatGeneratingConflictData(responseChatItemId, reusePreviousAi));
  }

  private static String formatMessage(
      String baseMessage, int httpStatus, int serverCode, String requestId) {
    String msg = (baseMessage == null || baseMessage.isBlank()) ? "FastGPT API error" : baseMessage;
    List<String> meta = new ArrayList<>();
    if (httpStatus > 0) {
      meta.add("status=" + httpStatus);
    }
    if (serverCode > 0) {
      meta.add("code=" + serverCode);
    }
    if (requestId != null && !requestId.isEmpty()) {
      meta.add("requestId=" + requestId);
    }
    if (meta.isEmpty()) {
      return msg;
    }
    return msg + " (" + String.join(", ", meta) + ")";
  }
}
