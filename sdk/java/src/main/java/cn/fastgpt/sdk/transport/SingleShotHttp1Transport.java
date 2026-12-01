package cn.fastgpt.sdk.transport;

import cn.fastgpt.sdk.errors.FastGPTAbortedException;
import cn.fastgpt.sdk.errors.FastGPTTimeoutException;
import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.http.HttpHeaders;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Supplier;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * Single-shot HTTP/1.1 transport used for non-retryable endpoints ({@code retryable == false})
 * so OpenJDK's built-in {@code HttpClient}/{@code HttpURLConnection} cannot transparently replay a
 * {@code GET} request across a dropped socket.
 */
final class SingleShotHttp1Transport {
  record Response(
      int statusCode, HttpHeaders headers, InputStream body, Runnable clearReadTimeout) {}

  private SingleShotHttp1Transport() {}

  static Response send(
      String method,
      String fullUrl,
      Map<String, List<String>> headers,
      byte[] bodyBytes,
      Supplier<InputStream> bodyStreamFactory,
      Duration timeout,
      FastGPTTransport.RequestCancelToken cancelToken,
      List<String> extraSecrets)
      throws IOException {
    URI uri = URI.create(fullUrl);
    String scheme = uri.getScheme() == null ? "http" : uri.getScheme().toLowerCase(Locale.ROOT);
    boolean tls = "https".equals(scheme);
    if (!tls && !"http".equals(scheme)) {
      throw new IOException("Unsupported URI scheme for single-shot transport: " + scheme);
    }

    String host = uri.getHost();
    if (host == null || host.isBlank()) {
      throw new IOException("Missing host in URI: " + fullUrl);
    }
    int port = uri.getPort() > 0 ? uri.getPort() : (tls ? 443 : 80);

    int timeoutMs =
        timeout != null && !timeout.isZero() && !timeout.isNegative()
            ? (int) Math.min(Integer.MAX_VALUE, Math.max(1L, timeout.toMillis()))
            : 0;

    if (cancelToken != null && cancelToken.isCanceled()) {
      throw new FastGPTAbortedException(
          "Request was canceled", 0, 0, "ABORTED", "", fullUrl, null, null, extraSecrets);
    }

    Socket socket = null;
    boolean handedOff = false;
    try {
      Socket rawSocket = new Socket();
      socket = rawSocket;
      if (cancelToken != null) {
        final Socket toClose = rawSocket;
        cancelToken.register(() -> closeQuietly(toClose));
      }
      if (timeoutMs > 0) {
        rawSocket.connect(new InetSocketAddress(host, port), timeoutMs);
        rawSocket.setSoTimeout(timeoutMs);
      } else {
        rawSocket.connect(new InetSocketAddress(host, port));
      }

      if (tls) {
        SSLSocket sslSocket =
            (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
                .createSocket(rawSocket, host, port, true);
        socket = sslSocket;
        if (cancelToken != null) {
          final Socket toCloseSsl = sslSocket;
          cancelToken.register(() -> closeQuietly(toCloseSsl));
        }
        SSLParameters sslParams = sslSocket.getSSLParameters();
        sslParams.setEndpointIdentificationAlgorithm("HTTPS");
        sslSocket.setSSLParameters(sslParams);
        if (timeoutMs > 0) {
          sslSocket.setSoTimeout(timeoutMs);
        }
        sslSocket.startHandshake();
      }

      String pathAndQuery = buildRawTarget(uri);
      String hostHeader =
          (tls && port == 443) || (!tls && port == 80) ? host : host + ":" + port;

      boolean chunkedBody = bodyStreamFactory != null;
      StringBuilder reqHead = new StringBuilder(256);
      reqHead.append(sanitizeHeader(method)).append(' ').append(pathAndQuery).append(" HTTP/1.1\r\n");
      reqHead.append("Host: ").append(sanitizeHeader(hostHeader)).append("\r\n");
      reqHead.append("Connection: close\r\n");

      boolean hasContentLength = false;
      if (headers != null) {
        for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
          String name = entry.getKey();
          if (name == null || name.isBlank()) {
            continue;
          }
          String lower = name.toLowerCase(Locale.ROOT);
          if ("host".equals(lower)
              || "connection".equals(lower)
              || "transfer-encoding".equals(lower)) {
            continue;
          }
          if ("content-length".equals(lower)) {
            if (chunkedBody) {
              continue;
            }
            hasContentLength = true;
          }
          if (entry.getValue() != null) {
            for (String value : entry.getValue()) {
              if (value != null) {
                reqHead
                    .append(sanitizeHeader(name))
                    .append(": ")
                    .append(sanitizeHeader(value))
                    .append("\r\n");
              }
            }
          }
        }
      }
      if (chunkedBody) {
        reqHead.append("Transfer-Encoding: chunked\r\n");
      } else if (bodyBytes != null && bodyBytes.length > 0 && !hasContentLength) {
        reqHead.append("Content-Length: ").append(bodyBytes.length).append("\r\n");
      }
      reqHead.append("\r\n");

      OutputStream out = socket.getOutputStream();
      out.write(reqHead.toString().getBytes(StandardCharsets.US_ASCII));
      if (chunkedBody) {
        try (InputStream bodyStream = bodyStreamFactory.get()) {
          byte[] buf = new byte[8192];
          int read;
          while ((read = bodyStream.read(buf)) != -1) {
            if (read == 0) {
              continue;
            }
            out.write((Integer.toHexString(read) + "\r\n").getBytes(StandardCharsets.US_ASCII));
            out.write(buf, 0, read);
            out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
          }
          out.write("0\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
        }
      } else if (bodyBytes != null && bodyBytes.length > 0) {
        out.write(bodyBytes);
      }
      out.flush();

      BufferedInputStream in = new BufferedInputStream(socket.getInputStream(), 8192);
      String statusLine = readHeaderLine(in);
      if (statusLine == null) {
        throw new EOFException("Connection closed before receiving HTTP status line");
      }
      int statusCode = parseStatusCode(statusLine);

      Map<String, List<String>> respHeaderMap = new LinkedHashMap<>();
      String line;
      while ((line = readHeaderLine(in)) != null && !line.isEmpty()) {
        int colon = line.indexOf(':');
        if (colon > 0) {
          String hName = line.substring(0, colon).trim();
          String hVal = line.substring(colon + 1).trim();
          if (!hName.isEmpty()) {
            respHeaderMap.computeIfAbsent(hName, k -> new ArrayList<>()).add(hVal);
          }
        }
      }

      HttpHeaders httpHeaders = HttpHeaders.of(respHeaderMap, (k, v) -> true);
      InputStream framedBody = createFramedStream(in, socket, statusCode, httpHeaders);
      final Socket activeSocket = socket;
      Runnable clearReadTimeout =
          () -> {
            try {
              if (!activeSocket.isClosed()) {
                activeSocket.setSoTimeout(0);
              }
            } catch (IOException ignored) {
            }
          };
      handedOff = true;
      return new Response(statusCode, httpHeaders, framedBody, clearReadTimeout);
    } catch (SocketTimeoutException timeoutEx) {
      throw new FastGPTTimeoutException(
          timeout != null
              ? "Request timed out after " + timeout.toMillis() + "ms"
              : "Request timed out",
          0,
          0,
          "TIMEOUT",
          "",
          fullUrl,
          null,
          timeoutEx,
          extraSecrets);
    } finally {
      if (!handedOff && socket != null) {
        closeQuietly(socket);
      }
    }
  }

  private static void closeQuietly(Socket socket) {
    if (socket != null) {
      try {
        socket.close();
      } catch (IOException ignored) {
      }
    }
  }

  private static InputStream createFramedStream(
      BufferedInputStream in, Socket socket, int statusCode, HttpHeaders headers) {
    if ((statusCode >= 100 && statusCode < 200) || statusCode == 204 || statusCode == 304) {
      return closeOnClose(new ByteArrayInputStream(new byte[0]), socket);
    }
    String te = headers.firstValue("Transfer-Encoding").orElse("");
    if (te.toLowerCase(Locale.ROOT).contains("chunked")) {
      return new ChunkedInputStream(in, socket);
    }
    String clStr = headers.firstValue("Content-Length").orElse(null);
    if (clStr != null) {
      try {
        long len = Long.parseLong(clStr.trim());
        if (len >= 0) {
          return new BoundedInputStream(in, socket, len);
        }
      } catch (NumberFormatException ignored) {
      }
    }
    return closeOnClose(in, socket);
  }

  private static InputStream closeOnClose(InputStream delegate, Socket socket) {
    return new InputStream() {
      @Override
      public int read() throws IOException {
        return delegate.read();
      }

      @Override
      public int read(byte[] b, int off, int len) throws IOException {
        return delegate.read(b, off, len);
      }

      @Override
      public void close() throws IOException {
        try {
          delegate.close();
        } finally {
          socket.close();
        }
      }
    };
  }

  private static String buildRawTarget(URI uri) {
    String path = uri.getRawPath();
    if (path == null || path.isEmpty()) {
      path = "/";
    }
    String query = uri.getRawQuery();
    return query == null || query.isEmpty() ? path : path + "?" + query;
  }

  private static String sanitizeHeader(String value) {
    return value.replace("\r", "").replace("\n", "");
  }

  private static int parseStatusCode(String statusLine) throws IOException {
    if (!statusLine.startsWith("HTTP/")) {
      throw new IOException("Malformed HTTP status line: " + statusLine);
    }
    String[] parts = statusLine.split("\\s+", 3);
    if (parts.length < 2) {
      throw new IOException("Malformed HTTP status line: " + statusLine);
    }
    try {
      return Integer.parseInt(parts[1]);
    } catch (NumberFormatException ex) {
      throw new IOException("Invalid HTTP status code in line: " + statusLine, ex);
    }
  }

  private static String readHeaderLine(BufferedInputStream in) throws IOException {
    ByteArrayOutputStream buf = new ByteArrayOutputStream(64);
    int b = in.read();
    if (b == -1) {
      return null;
    }
    while (b != -1) {
      if (b == '\n') {
        break;
      }
      if (b != '\r') {
        buf.write(b);
      }
      b = in.read();
    }
    return buf.toString(StandardCharsets.ISO_8859_1);
  }

  private static final class BoundedInputStream extends InputStream {
    private final InputStream in;
    private final Socket socket;
    private long remaining;

    BoundedInputStream(InputStream in, Socket socket, long length) {
      this.in = in;
      this.socket = socket;
      this.remaining = length;
    }

    @Override
    public int read() throws IOException {
      if (remaining <= 0) {
        return -1;
      }
      int b = in.read();
      if (b >= 0) {
        remaining--;
      } else {
        throw new EOFException("Premature EOF before Content-Length completed");
      }
      return b;
    }

    @Override
    public int read(byte[] b, int off, int len) throws IOException {
      if (remaining <= 0) {
        return -1;
      }
      int toRead = (int) Math.min(len, remaining);
      int n = in.read(b, off, toRead);
      if (n == -1) {
        throw new EOFException("Premature EOF before Content-Length completed");
      }
      remaining -= n;
      return n;
    }

    @Override
    public void close() throws IOException {
      try {
        in.close();
      } finally {
        socket.close();
      }
    }
  }

  private static final class ChunkedInputStream extends InputStream {
    private final BufferedInputStream in;
    private final Socket socket;
    private long chunkRemaining = 0;
    private boolean eof = false;

    ChunkedInputStream(BufferedInputStream in, Socket socket) {
      this.in = in;
      this.socket = socket;
    }

    @Override
    public int read() throws IOException {
      byte[] one = new byte[1];
      int n = read(one, 0, 1);
      return n <= 0 ? -1 : (one[0] & 0xFF);
    }

    @Override
    public int read(byte[] b, int off, int len) throws IOException {
      if (eof) {
        return -1;
      }
      if (len == 0) {
        return 0;
      }
      while (chunkRemaining == 0) {
        String sizeLine = readHeaderLine(in);
        if (sizeLine == null) {
          throw new EOFException("Premature EOF while reading HTTP chunk size");
        }
        int semi = sizeLine.indexOf(';');
        String hex = (semi >= 0 ? sizeLine.substring(0, semi) : sizeLine).trim();
        long size;
        try {
          size = Long.parseLong(hex, 16);
        } catch (NumberFormatException ex) {
          throw new IOException("Invalid HTTP chunk size: " + sizeLine, ex);
        }
        if (size == 0) {
          String trailer;
          while ((trailer = readHeaderLine(in)) != null && !trailer.isEmpty()) {}
          eof = true;
          return -1;
        }
        chunkRemaining = size;
      }
      int toRead = (int) Math.min(len, chunkRemaining);
      int n = in.read(b, off, toRead);
      if (n == -1) {
        throw new EOFException("Premature EOF inside HTTP chunk payload");
      }
      chunkRemaining -= n;
      if (chunkRemaining == 0) {
        String after = readHeaderLine(in);
        if (after == null) {
          throw new EOFException("Premature EOF after HTTP chunk payload");
        }
      }
      return n;
    }

    @Override
    public void close() throws IOException {
      try {
        in.close();
      } finally {
        socket.close();
      }
    }
  }
}
