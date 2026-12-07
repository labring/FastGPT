package cn.fastgpt.sdk;

import cn.fastgpt.sdk.errors.FastGPTAbortedException;
import cn.fastgpt.sdk.errors.FastGPTException;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * Streaming binary response wrapper for archive downloads ({@code datasets.collections.batchDownload}).
 * Tracks normal EOF separately from explicit {@link #close()} so repeated reads after clean EOF
 * continue returning {@code -1} without triggering spurious abort exceptions or {@code onError} hooks.
 */
public final class BinaryStream implements AutoCloseable {
  private final InputStream rawStream;
  private final RawResponse response;
  private final String contentType;
  private final long contentLength;
  private final Function<Throwable, FastGPTException> errorClassifier;
  private final Consumer<FastGPTException> errorReporter;

  private final AtomicBoolean closed = new AtomicBoolean(false);
  private final AtomicBoolean eof = new AtomicBoolean(false);
  private final AtomicBoolean transportClosed = new AtomicBoolean(false);
  private final AtomicBoolean errorReported = new AtomicBoolean(false);
  private final AtomicReference<FastGPTException> cachedError = new AtomicReference<>();

  public BinaryStream(
      InputStream rawStream,
      RawResponse response,
      String contentType,
      long contentLength,
      Function<Throwable, FastGPTException> errorClassifier,
      Consumer<FastGPTException> errorReporter) {
    this.rawStream = rawStream;
    this.response = response;
    this.contentType = contentType == null ? "" : contentType;
    this.contentLength = contentLength;
    this.errorClassifier = errorClassifier;
    this.errorReporter = errorReporter;
  }

  public RawResponse response() {
    return response;
  }

  public String contentType() {
    return contentType;
  }

  public long contentLength() {
    return contentLength;
  }

  /** Returns an {@link InputStream} view over the downloaded bytes with SDK error mapping. */
  public InputStream inputStream() {
    return new ManagedInputStream();
  }

  /** Streams all remaining bytes directly into {@code out} without buffering the full archive. */
  public long writeTo(OutputStream out) throws IOException {
    Objects.requireNonNull(out, "out must not be null");
    try (InputStream in = inputStream()) {
      return in.transferTo(out);
    }
  }

  /** Streams all remaining bytes directly to {@code path}. */
  public long writeTo(Path path) throws IOException {
    Objects.requireNonNull(path, "path must not be null");
    try (OutputStream out = Files.newOutputStream(path)) {
      return writeTo(out);
    }
  }

  /** Reads all remaining bytes into memory and closes the stream. */
  public byte[] bytes() throws IOException {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    writeTo(out);
    return out.toByteArray();
  }

  @Override
  public void close() {
    if (!eof.get()) {
      closed.set(true);
    }
    closeTransport();
  }

  private void closeTransport() {
    if (transportClosed.compareAndSet(false, true) && rawStream != null) {
      try {
        rawStream.close();
      } catch (IOException ignored) {
        // Transport cleanup errors on close are suppressed to match idempotent close semantics.
      }
    }
  }

  private FastGPTException recordAndReportFailure(Throwable cause) {
    FastGPTException existing = cachedError.get();
    if (existing != null) {
      return existing;
    }
    FastGPTException mapped =
        errorClassifier != null
            ? errorClassifier.apply(cause)
            : new FastGPTAbortedException(
                cause != null ? cause.getMessage() : "Binary stream aborted",
                0,
                0,
                "",
                response != null ? response.requestId() : "",
                response != null ? response.url() : "",
                null,
                cause,
                null);
    if (cachedError.compareAndSet(null, mapped) && errorReported.compareAndSet(false, true)) {
      if (errorReporter != null) {
        errorReporter.accept(mapped);
      }
    }
    return cachedError.get();
  }

  private final class ManagedInputStream extends InputStream {
    @Override
    public int read() throws IOException {
      byte[] buf = new byte[1];
      int n = read(buf, 0, 1);
      return n <= 0 ? n : (buf[0] & 0xFF);
    }

    @Override
    public int read(byte[] b, int off, int len) throws IOException {
      Objects.checkFromIndexSize(off, len, b.length);
      if (len == 0) {
        return 0;
      }
      FastGPTException existing = cachedError.get();
      if (existing != null) {
        throw existing;
      }
      if (eof.get()) {
        return -1;
      }
      if (closed.get()) {
        throw recordAndReportFailure(
            new FastGPTAbortedException(
                "BinaryStream is closed",
                0,
                0,
                "",
                response != null ? response.requestId() : "",
                response != null ? response.url() : "",
                null,
                null,
                null));
      }
      if (rawStream == null) {
        eof.set(true);
        closeTransport();
        return -1;
      }

      try {
        int n = rawStream.read(b, off, len);
        if (n == -1) {
          if (closed.get()) {
            closeTransport();
            throw recordAndReportFailure(
                new FastGPTAbortedException(
                    "BinaryStream aborted before EOF",
                    0,
                    0,
                    "",
                    response != null ? response.requestId() : "",
                    response != null ? response.url() : "",
                    null,
                    null,
                    null));
          }
          eof.set(true);
          closeTransport();
          return -1;
        }
        return n;
      } catch (FastGPTException ex) {
        closeTransport();
        throw recordAndReportFailure(ex);
      } catch (Throwable ex) {
        closeTransport();
        throw recordAndReportFailure(ex);
      }
    }

    @Override
    public void close() {
      BinaryStream.this.close();
    }
  }
}
