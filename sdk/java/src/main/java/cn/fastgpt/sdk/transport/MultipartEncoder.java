package cn.fastgpt.sdk.transport;

import cn.fastgpt.sdk.BinaryInput;
import cn.fastgpt.sdk.FileUpload;
import cn.fastgpt.sdk.errors.FastGPTBadRequestException;
import com.fasterxml.jackson.databind.JsonNode;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.List;

/**
 * Encodes {@code multipart/form-data} bodies matching FastGPT upload conventions.
 */
public final class MultipartEncoder {
  private static final SecureRandom RANDOM = new SecureRandom();

  public record EncodedMultipart(String contentTypeHeader, byte[] body) {}

  private MultipartEncoder() {}

  public static EncodedMultipart encodeFileAndJsonData(
      String fieldName,
      Object fileOrFiles,
      JsonNode jsonData,
      String url)
      throws IOException {
    String boundary = generateBoundary();
    ByteArrayOutputStream out = new ByteArrayOutputStream();

    appendFileValue(out, boundary, fieldName, fileOrFiles, url);

    if (jsonData != null && jsonData.isObject() && !jsonData.isEmpty()) {
      String serialized = JsonCodec.writeValueAsString(jsonData);
      writePartHeader(out, boundary, "data", null, null);
      out.write(serialized.getBytes(StandardCharsets.UTF_8));
      out.write("\r\n".getBytes(StandardCharsets.UTF_8));
    }

    out.write(("--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
    return new EncodedMultipart("multipart/form-data; boundary=" + boundary, out.toByteArray());
  }

  private static void appendFileValue(
      ByteArrayOutputStream out,
      String boundary,
      String fieldName,
      Object value,
      String url)
      throws IOException {
    if (value == null) {
      throw new FastGPTBadRequestException(
          "Multipart upload field \"" + fieldName + "\" is required.",
          400,
          0,
          "BAD_REQUEST",
          "",
          url,
          null,
          null,
          List.of());
    }
    if (value instanceof List<?> list) {
      if (list.isEmpty()) {
        throw new FastGPTBadRequestException(
            "Multipart upload field \"" + fieldName + "\" cannot be empty.",
            400,
            0,
            "BAD_REQUEST",
            "",
            url,
            null,
            null,
            List.of());
      }
      for (Object item : list) {
        appendSingleFile(out, boundary, fieldName, item, url);
      }
      return;
    }
    if (value.getClass().isArray() && !(value instanceof byte[])) {
      int len = java.lang.reflect.Array.getLength(value);
      if (len == 0) {
        throw new FastGPTBadRequestException(
            "Multipart upload field \"" + fieldName + "\" cannot be empty.",
            400,
            0,
            "BAD_REQUEST",
            "",
            url,
            null,
            null,
            List.of());
      }
      for (int i = 0; i < len; i++) {
        appendSingleFile(out, boundary, fieldName, java.lang.reflect.Array.get(value, i), url);
      }
      return;
    }
    appendSingleFile(out, boundary, fieldName, value, url);
  }

  private static void appendSingleFile(
      ByteArrayOutputStream out,
      String boundary,
      String fieldName,
      Object item,
      String url)
      throws IOException {
    if (item instanceof FileUpload upload) {
      String filename = sanitizeFilename(upload.filename());
      String contentType =
          upload.contentType() != null && !upload.contentType().isBlank()
              ? sanitizeHeaderValue(upload.contentType())
              : "application/octet-stream";
      writePartHeader(out, boundary, fieldName, filename, contentType);
      out.write(upload.readAllBytes());
      out.write("\r\n".getBytes(StandardCharsets.UTF_8));
      return;
    }
    if (item instanceof BinaryInput binary) {
      String contentType =
          binary.contentType() != null && !binary.contentType().isBlank()
              ? sanitizeHeaderValue(binary.contentType())
              : "application/octet-stream";
      writePartHeader(out, boundary, fieldName, "upload.bin", contentType);
      byte[] bytes =
          binary.bytes() != null ? binary.bytes() : binary.stream().readAllBytes();
      out.write(bytes);
      out.write("\r\n".getBytes(StandardCharsets.UTF_8));
      return;
    }
    if (item instanceof byte[] bytes) {
      writePartHeader(out, boundary, fieldName, "upload.bin", "application/octet-stream");
      out.write(bytes);
      out.write("\r\n".getBytes(StandardCharsets.UTF_8));
      return;
    }
    throw new FastGPTBadRequestException(
        "Unsupported file upload value for field \"" + fieldName + "\": " + item.getClass().getName(),
        400,
        0,
        "BAD_REQUEST",
        "",
        url,
        null,
        null,
        List.of());
  }

  private static void writePartHeader(
      ByteArrayOutputStream out,
      String boundary,
      String name,
      String filename,
      String contentType)
      throws IOException {
    StringBuilder header = new StringBuilder();
    header.append("--").append(boundary).append("\r\n");
    header
        .append("Content-Disposition: form-data; name=\"")
        .append(sanitizeFilename(name))
        .append("\"");
    if (filename != null) {
      header.append("; filename=\"").append(filename).append("\"");
    }
    header.append("\r\n");
    if (contentType != null) {
      header.append("Content-Type: ").append(contentType).append("\r\n");
    }
    header.append("\r\n");
    out.write(header.toString().getBytes(StandardCharsets.UTF_8));
  }

  private static String sanitizeFilename(String input) {
    if (input == null || input.isBlank()) {
      return "upload.bin";
    }
    return input.replace("\"", "_").replace("\r", "").replace("\n", "");
  }

  private static String sanitizeHeaderValue(String input) {
    return input.replace("\r", "").replace("\n", "").trim();
  }

  private static String generateBoundary() {
    byte[] bytes = new byte[16];
    RANDOM.nextBytes(bytes);
    return "----FastGPTBoundary" + HexFormat.of().formatHex(bytes);
  }
}
