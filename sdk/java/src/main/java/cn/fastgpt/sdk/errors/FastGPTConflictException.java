package cn.fastgpt.sdk.errors;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;

/** Concurrency or state conflict error (409 / {@code chatIsGenerating}). */
public class FastGPTConflictException extends FastGPTException {
  public FastGPTConflictException(
      String message,
      int httpStatus,
      int serverCode,
      String statusText,
      String requestId,
      String url,
      JsonNode data,
      Throwable cause,
      List<String> extraSecrets) {
    super(message, httpStatus, serverCode, statusText, requestId, url, data, cause, extraSecrets);
  }
}
