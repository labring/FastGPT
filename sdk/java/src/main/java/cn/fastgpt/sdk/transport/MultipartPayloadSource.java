package cn.fastgpt.sdk.transport;

/**
 * Internal marker interface implemented by generated multipart request parameter classes
 * so the transport can extract binary/file upload payloads without reflection.
 */
public interface MultipartPayloadSource {
  Object multipartFileValue();
}
