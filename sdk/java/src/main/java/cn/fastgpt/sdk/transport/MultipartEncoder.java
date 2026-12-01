package cn.fastgpt.sdk.transport;

import cn.fastgpt.sdk.BinaryInput;
import cn.fastgpt.sdk.FileUpload;
import cn.fastgpt.sdk.errors.FastGPTBadRequestException;
import com.fasterxml.jackson.databind.JsonNode;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.function.Supplier;

/**
 * Encodes {@code multipart/form-data} requests lazily as bounded streams so large uploads are not
 * duplicated in heap memory.
 */
public final class MultipartEncoder {
  private static final SecureRandom RANDOM = new SecureRandom();
  private static final byte[] CRLF_BYTES = "\r\n".getBytes(StandardCharsets.UTF_8);

  @FunctionalInterface
  private interface StreamSupplier {
    InputStream get() throws IOException;
  }

  public record EncodedMultipart(
      String contentTypeHeader, Supplier<InputStream> bodyStreamFactory, boolean replayable) {}

  private MultipartEncoder() {}

  public static EncodedMultipart encodeFileAndJsonData(
      String fieldName,
      Object fileOrFiles,
      JsonNode jsonData,
      String url)
      throws IOException {
    String boundary = generateBoundary();
    List<FilePartSpec> fileParts = collectFileParts(fieldName, fileOrFiles, url);

    boolean allReplayable = true;
    for (FilePartSpec part : fileParts) {
      if (!part.isReplayable()) {
        allReplayable = false;
        break;
      }
    }

    byte[] jsonDataPart = buildJsonDataPart(boundary, jsonData);
    byte[] closingBoundary = ("--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8);

    Supplier<InputStream> bodyFactory =
        () -> {
          List<StreamSupplier> segments = new ArrayList<>(fileParts.size() * 3 + 2);
          for (FilePartSpec part : fileParts) {
            byte[] headerBytes =
                formatPartHeader(boundary, fieldName, part.filename(), part.contentType());
            segments.add(() -> new ByteArrayInputStream(headerBytes));
            segments.add(part::openStream);
            segments.add(() -> new ByteArrayInputStream(CRLF_BYTES));
          }
          if (jsonDataPart.length > 0) {
            segments.add(() -> new ByteArrayInputStream(jsonDataPart));
          }
          segments.add(() -> new ByteArrayInputStream(closingBoundary));
          return new LazySequenceInputStream(segments);
        };

    return new EncodedMultipart(
        "multipart/form-data; boundary=" + boundary, bodyFactory, allReplayable);
  }

  private static byte[] buildJsonDataPart(String boundary, JsonNode jsonData) throws IOException {
    if (jsonData == null || !jsonData.isObject() || jsonData.isEmpty()) {
      return new byte[0];
    }
    byte[] header = formatPartHeader(boundary, "data", null, null);
    byte[] serialized = JsonCodec.writeValueAsString(jsonData).getBytes(StandardCharsets.UTF_8);
    byte[] combined = new byte[header.length + serialized.length + CRLF_BYTES.length];
    System.arraycopy(header, 0, combined, 0, header.length);
    System.arraycopy(serialized, 0, combined, header.length, serialized.length);
    System.arraycopy(
        CRLF_BYTES, 0, combined, header.length + serialized.length, CRLF_BYTES.length);
    return combined;
  }

  private static List<FilePartSpec> collectFileParts(
      String fieldName, Object value, String url) {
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
    List<FilePartSpec> out = new ArrayList<>();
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
        out.add(toFilePartSpec(fieldName, item, url));
      }
      return out;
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
        out.add(toFilePartSpec(fieldName, java.lang.reflect.Array.get(value, i), url));
      }
      return out;
    }
    out.add(toFilePartSpec(fieldName, value, url));
    return out;
  }

  private static FilePartSpec toFilePartSpec(String fieldName, Object item, String url) {
    if (item instanceof FileUpload upload) {
      String filename = sanitizeFilename(upload.filename());
      String contentType =
          upload.contentType() != null && !upload.contentType().isBlank()
              ? sanitizeHeaderValue(upload.contentType())
              : "application/octet-stream";
      return new FilePartSpec(filename, contentType, upload::isReplayable, upload::openStream);
    }
    if (item instanceof BinaryInput binary) {
      String contentType =
          binary.contentType() != null && !binary.contentType().isBlank()
              ? sanitizeHeaderValue(binary.contentType())
              : "application/octet-stream";
      if (binary.bytes() != null) {
        byte[] bytes = binary.bytes();
        return new FilePartSpec(
            "upload.bin", contentType, () -> true, () -> new ByteArrayInputStream(bytes));
      }
      InputStream stream = binary.stream();
      return new FilePartSpec("upload.bin", contentType, () -> false, () -> stream);
    }
    if (item instanceof byte[] bytes) {
      return new FilePartSpec(
          "upload.bin",
          "application/octet-stream",
          () -> true,
          () -> new ByteArrayInputStream(bytes));
    }
    throw new FastGPTBadRequestException(
        "Unsupported file upload value for field \""
            + fieldName
            + "\": "
            + (item == null ? "null" : item.getClass().getName()),
        400,
        0,
        "BAD_REQUEST",
        "",
        url,
        null,
        null,
        List.of());
  }

  private static byte[] formatPartHeader(
      String boundary, String name, String filename, String contentType) {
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
    return header.toString().getBytes(StandardCharsets.UTF_8);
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

  private record FilePartSpec(
      String filename,
      String contentType,
      Supplier<Boolean> replayableSupplier,
      StreamSupplier opener) {
    boolean isReplayable() {
      return Boolean.TRUE.equals(replayableSupplier.get());
    }

    InputStream openStream() throws IOException {
      return opener.get();
    }
  }

  /**
   * Streams heterogeneous multipart segments sequentially, opening each stream lazily and closing
   * completed segments immediately.
   */
  private static final class LazySequenceInputStream extends InputStream {
    private final List<StreamSupplier> suppliers;
    private int index = 0;
    private InputStream current;
    private boolean closed = false;

    LazySequenceInputStream(List<StreamSupplier> suppliers) {
      this.suppliers = suppliers;
    }

    @Override
    public int read() throws IOException {
      byte[] single = new byte[1];
      int n = read(single, 0, 1);
      return n == -1 ? -1 : (single[0] & 0xFF);
    }

    @Override
    public int read(byte[] b, int off, int len) throws IOException {
      if (closed) {
        return -1;
      }
      if (len == 0) {
        return 0;
      }
      while (true) {
        if (current == null) {
          if (index >= suppliers.size()) {
            return -1;
          }
          current = suppliers.get(index++).get();
        }
        int n = current.read(b, off, len);
        if (n >= 0) {
          return n;
        }
        current.close();
        current = null;
      }
    }

    @Override
    public void close() throws IOException {
      if (closed) {
        return;
      }
      closed = true;
      if (current != null) {
        try {
          current.close();
        } finally {
          current = null;
        }
      }
    }
  }
}
