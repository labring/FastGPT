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

  /**
   * Produces a log/hook-safe copy of {@code ex} preserving concrete exception class and diagnostic
   * metadata while stripping unredacted {@code data} payloads.
   */
  public static FastGPTException sanitizeForObservability(
      FastGPTException ex, List<String> extraSecrets) {
    if (ex == null) {
      return null;
    }
    String msg = ex.baseMessage() != null && !ex.baseMessage().isEmpty() ? ex.baseMessage() : ex.getMessage();
    int httpStatus = ex.httpStatus();
    int serverCode = ex.serverCode();
    String statusText = ex.statusText();
    String requestId = ex.requestId();
    String url = ex.url();
    Throwable cause = ex.getCause();

    if (ex instanceof FastGPTAuthException) {
      return new FastGPTAuthException(
          msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
    }
    if (ex instanceof FastGPTBadRequestException) {
      return new FastGPTBadRequestException(
          msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
    }
    if (ex instanceof FastGPTConflictException) {
      return new FastGPTConflictException(
          msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
    }
    if (ex instanceof FastGPTNotFoundException) {
      return new FastGPTNotFoundException(
          msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
    }
    if (ex instanceof FastGPTRateLimitException) {
      return new FastGPTRateLimitException(
          msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
    }
    if (ex instanceof FastGPTServerException) {
      return new FastGPTServerException(
          msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
    }
    if (ex instanceof FastGPTTimeoutException) {
      return new FastGPTTimeoutException(
          msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
    }
    if (ex instanceof FastGPTNetworkException) {
      return new FastGPTNetworkException(
          msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
    }
    if (ex instanceof FastGPTAbortedException) {
      return new FastGPTAbortedException(
          msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
    }
    return new FastGPTException(
        msg, httpStatus, serverCode, statusText, requestId, url, null, cause, extraSecrets);
  }
}
