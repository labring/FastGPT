package cn.fastgpt.sdk.errors;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;
import java.util.regex.Pattern;

/**
 * Maps HTTP statuses, legacy HTTP 200/500 business error envelopes, and SSE error frames onto typed
 * {@link FastGPTException} subclasses.
 */
public final class ErrorMapper {
  private static final Pattern AUTH_STATUS_TEXT_RE =
      Pattern.compile("(?i)(?:^unAuth|UnAuth$|^unPermission$)");
  private static final Pattern NOT_FOUND_STATUS_TEXT_RE =
      Pattern.compile("(?i)(?:^unExist|UnExist$|NotFound|NotExist|not_found)");

  private ErrorMapper() {}

  public static FastGPTException mapApiError(
      String message,
      int httpStatus,
      int serverCode,
      String statusText,
      String requestId,
      String url,
      JsonNode data,
      Throwable cause,
      List<String> extraSecrets) {
    String safeStatusText = statusText == null ? "" : statusText;
    if (httpStatus != 0 && httpStatus != 200 && httpStatus != 500) {
      if (httpStatus < 200 || (httpStatus >= 300 && httpStatus < 400)) {
        return new FastGPTException(
            message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
      }
      if (httpStatus == 401 || httpStatus == 403) {
        return new FastGPTAuthException(
            message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
      }
      if (httpStatus == 409) {
        return new FastGPTConflictException(
            message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
      }
      if (httpStatus == 429) {
        return new FastGPTRateLimitException(
            message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
      }
      if (httpStatus == 404 || httpStatus == 410) {
        return new FastGPTNotFoundException(
            message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
      }
      if (httpStatus >= 400 && httpStatus < 500) {
        return new FastGPTBadRequestException(
            message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
      }
      return new FastGPTServerException(
          message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
    }

    if (serverCode == 401
        || serverCode == 403
        || serverCode == 514
        || (!safeStatusText.isEmpty() && AUTH_STATUS_TEXT_RE.matcher(safeStatusText).find())) {
      return new FastGPTAuthException(
          message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
    }

    if (serverCode == 409 || "chatIsGenerating".equals(safeStatusText)) {
      return new FastGPTConflictException(
          message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
    }

    if (serverCode == 429
        || "tooManyRequest".equals(safeStatusText)
        || "uploadFileIntervalLimit".equals(safeStatusText)) {
      return new FastGPTRateLimitException(
          message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
    }

    if (serverCode == 404
        || serverCode == 410
        || (!safeStatusText.isEmpty() && NOT_FOUND_STATUS_TEXT_RE.matcher(safeStatusText).find())) {
      return new FastGPTNotFoundException(
          message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
    }

    if (serverCode >= 400 && serverCode < 500) {
      return new FastGPTBadRequestException(
          message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
    }

    return new FastGPTServerException(
        message, httpStatus, serverCode, safeStatusText, requestId, url, data, cause, extraSecrets);
  }
}
