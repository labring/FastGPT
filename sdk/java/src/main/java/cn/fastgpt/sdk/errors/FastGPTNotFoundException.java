package cn.fastgpt.sdk.errors;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;

/** Missing resource or invisible target error (404 / 410 / *UnExist / *NotFound). */
public class FastGPTNotFoundException extends FastGPTException {
  public FastGPTNotFoundException(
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
