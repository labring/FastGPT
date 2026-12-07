package cn.fastgpt.sdk.errors;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;

/** FastGPT server-side error (HTTP 5xx or uncategorized legacy server error). */
public class FastGPTServerException extends FastGPTException {
  public FastGPTServerException(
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
