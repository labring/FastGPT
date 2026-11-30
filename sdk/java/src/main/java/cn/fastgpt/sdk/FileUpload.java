package cn.fastgpt.sdk;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Objects;

/**
 * Represents a file part uploaded in a {@code multipart/form-data} request.
 */
public final class FileUpload {
  private final String filename;
  private final String contentType;
  private final byte[] bytes;
  private final InputStream stream;
  private final Path path;

  private FileUpload(String filename, String contentType, byte[] bytes, InputStream stream, Path path) {
    this.filename = filename;
    this.contentType = contentType;
    this.bytes = bytes;
    this.stream = stream;
    this.path = path;
  }

  /** Creates a {@link FileUpload} from in-memory bytes. */
  public static FileUpload ofBytes(String filename, byte[] bytes) {
    return ofBytes(filename, bytes, "application/octet-stream");
  }

  /** Creates a {@link FileUpload} from in-memory bytes with an explicit MIME content type. */
  public static FileUpload ofBytes(String filename, byte[] bytes, String contentType) {
    Objects.requireNonNull(bytes, "bytes must not be null");
    return new FileUpload(
        filename != null && !filename.isEmpty() ? filename : "upload.bin",
        contentType != null && !contentType.isEmpty() ? contentType : "application/octet-stream",
        Arrays.copyOf(bytes, bytes.length),
        null,
        null);
  }

  /** Creates a {@link FileUpload} backed by an {@link InputStream}. */
  public static FileUpload ofStream(String filename, InputStream stream, String contentType) {
    Objects.requireNonNull(stream, "stream must not be null");
    return new FileUpload(
        filename != null && !filename.isEmpty() ? filename : "upload.bin",
        contentType != null && !contentType.isEmpty() ? contentType : "application/octet-stream",
        null,
        stream,
        null);
  }

  /** Creates a {@link FileUpload} backed by a local file {@link Path}. */
  public static FileUpload ofPath(Path path) {
    return ofPath(path, null, null);
  }

  /** Creates a {@link FileUpload} backed by a local file {@link Path} with optional name and MIME type. */
  public static FileUpload ofPath(Path path, String filename, String contentType) {
    Objects.requireNonNull(path, "path must not be null");
    String resolvedName =
        filename != null && !filename.isEmpty()
            ? filename
            : (path.getFileName() != null ? path.getFileName().toString() : "upload.bin");
    return new FileUpload(
        resolvedName,
        contentType != null && !contentType.isEmpty() ? contentType : "application/octet-stream",
        null,
        null,
        path);
  }

  public String filename() {
    return filename;
  }

  public String contentType() {
    return contentType;
  }

  public byte[] readAllBytes() throws IOException {
    if (bytes != null) {
      return bytes;
    }
    if (path != null) {
      return Files.readAllBytes(path);
    }
    return stream.readAllBytes();
  }
}
