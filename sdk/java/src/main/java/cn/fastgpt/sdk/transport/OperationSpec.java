package cn.fastgpt.sdk.transport;

import java.util.List;

/**
 * Metadata describing a generated FastGPT API endpoint for transport execution.
 */
public record OperationSpec(
    String id,
    String method,
    String path,
    ResponseMode responseMode,
    RequestContentType contentType,
    MultipartMode multipartMode,
    List<String> pathParams,
    List<String> queryParams,
    ContextCarrier appIdCarrier,
    ContextCarrier identityCarrier,
    boolean supportsIdentity,
    boolean requiresAppId,
    boolean retryable,
    String fileFieldName) {

  public OperationSpec {
    pathParams = pathParams == null ? List.of() : List.copyOf(pathParams);
    queryParams = queryParams == null ? List.of() : List.copyOf(queryParams);
    appIdCarrier = appIdCarrier == null ? ContextCarrier.NONE : appIdCarrier;
    identityCarrier = identityCarrier == null ? ContextCarrier.NONE : identityCarrier;
    fileFieldName = fileFieldName == null || fileFieldName.isEmpty() ? "file" : fileFieldName;
  }

  public enum ResponseMode {
    ENVELOPE,
    RAW_JSON,
    VOID,
    BINARY
  }

  public enum RequestContentType {
    NONE,
    JSON,
    MULTIPART
  }

  public enum MultipartMode {
    NONE,
    FILE_AND_JSON_DATA
  }

  public enum ContextCarrier {
    NONE,
    BODY,
    QUERY
  }
}
