package cn.fastgpt.sdk.errors;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;

/** Request handshake or full-attempt timeout error. */
public class FastGPTTimeoutException extends FastGPTException {
  public FastGPTTimeoutException(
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
