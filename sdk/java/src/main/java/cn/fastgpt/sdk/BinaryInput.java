package cn.fastgpt.sdk;

import java.io.InputStream;
import java.util.Arrays;
import java.util.Objects;

/**
 * Raw binary payload for {@code application/octet-stream} requests.
 */
public final class BinaryInput {
  private final String contentType;
  private final byte[] bytes;
  private final InputStream stream;

  private BinaryInput(String contentType, byte[] bytes, InputStream stream) {
    this.contentType = contentType;
    this.bytes = bytes;
    this.stream = stream;
  }

  public static BinaryInput ofBytes(byte[] bytes) {
    return ofBytes(bytes, "application/octet-stream");
  }

  public static BinaryInput ofBytes(byte[] bytes, String contentType) {
    Objects.requireNonNull(bytes, "bytes must not be null");
    return new BinaryInput(
        contentType != null && !contentType.isEmpty() ? contentType : "application/octet-stream",
        Arrays.copyOf(bytes, bytes.length),
        null);
  }

  public static BinaryInput ofStream(InputStream stream, String contentType) {
    Objects.requireNonNull(stream, "stream must not be null");
    return new BinaryInput(
        contentType != null && !contentType.isEmpty() ? contentType : "application/octet-stream",
        null,
        stream);
  }

  public String contentType() {
    return contentType;
  }

  public byte[] bytes() {
    return bytes;
  }

  public InputStream stream() {
    return stream;
  }
}
