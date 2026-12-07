package cn.fastgpt.sdk.errors;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;

/** Rate-limit or quota exhaustion error (429 / {@code tooManyRequest} / {@code uploadFileIntervalLimit}). */
public class FastGPTRateLimitException extends FastGPTException {
  public FastGPTRateLimitException(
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
