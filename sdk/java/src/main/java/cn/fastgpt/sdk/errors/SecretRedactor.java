package cn.fastgpt.sdk.errors;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Scrubs Bearer tokens, FastGPT/OpenAPI keys, query secrets, and upload tokens from messages, URLs,
 * and cause chains.
 */
public final class SecretRedactor {
  private static final Pattern BEARER_RE =
      Pattern.compile("(?i)\\b(Bearer\\s+)([A-Za-z0-9._-]{8,})");
  private static final Pattern FASTGPT_KEY_RE =
      Pattern.compile("\\b((?:fastgpt|openapi)-[A-Za-z0-9_-]{8,})");
  private static final Pattern QUERY_SECRET_RE =
      Pattern.compile("(?i)([?&](?:ticket|token|apiKey)=)([^&#\\s\"']+)");
  private static final Pattern UPLOAD_PATH_RE =
      Pattern.compile("(?i)(/system/file/u/)([^/?#\\s\"']{8,})");
  private static final Pattern BEARER_PREFIX_RE = Pattern.compile("(?i)^Bearer\\s+");
  private static final int MAX_CAUSE_DEPTH = 6;

  private SecretRedactor() {}

  public static boolean isSensitiveHeaderName(String name) {
    if (name == null || name.isBlank()) {
      return false;
    }
    String lower = name.toLowerCase(Locale.ROOT).trim();
    return "authorization".equals(lower)
        || "proxy-authorization".equals(lower)
        || "cookie".equals(lower)
        || "set-cookie".equals(lower)
        || "x-api-key".equals(lower)
        || "api-key".equals(lower)
        || lower.contains("token")
        || lower.contains("secret")
        || lower.contains("key");
  }

  public static Map<String, List<String>> redactHeaders(
      Map<String, List<String>> headers, List<String> extraSecrets) {
    if (headers == null || headers.isEmpty()) {
      return Map.of();
    }
    Map<String, List<String>> out = new LinkedHashMap<>(headers.size());
    for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
      String key = entry.getKey();
      List<String> values = entry.getValue();
      if (key == null || values == null) {
        continue;
      }
      List<String> redacted = new ArrayList<>(values.size());
      boolean sensitive = isSensitiveHeaderName(key);
      for (String v : values) {
        if (v == null) {
          continue;
        }
        if (sensitive) {
          String trimmed = v.trim();
          if (trimmed.regionMatches(true, 0, "Bearer ", 0, 7)) {
            redacted.add("Bearer " + maskToken(trimmed.substring(7).trim()));
          } else {
            redacted.add(maskToken(trimmed));
          }
        } else {
          redacted.add(redact(v, extraSecrets));
        }
      }
      out.put(key, Collections.unmodifiableList(redacted));
    }
    return Collections.unmodifiableMap(out);
  }

  public static String maskToken(String secret) {
    if (secret == null || secret.length() <= 8) {
      return "****";
    }
    return secret.substring(0, 4) + "****" + secret.substring(secret.length() - 4);
  }

  public static String redact(String input, List<String> extraSecrets) {
    if (input == null || input.isEmpty()) {
      return input;
    }
    String result = replacePattern(BEARER_RE, input, true);
    result = replacePattern(FASTGPT_KEY_RE, result, false);
    result = QUERY_SECRET_RE.matcher(result).replaceAll("$1****");
    result = UPLOAD_PATH_RE.matcher(result).replaceAll("$1****");

    if (extraSecrets != null) {
      Set<String> sorted = new LinkedHashSet<>(extraSecrets);
      List<String> list = new ArrayList<>(sorted);
      list.sort((a, b) -> Integer.compare(b.length(), a.length()));
      for (String raw : list) {
        if (raw == null) {
          continue;
        }
        String normalized = BEARER_PREFIX_RE.matcher(raw.trim()).replaceFirst("").trim();
        if (normalized.length() >= 6 && result.contains(normalized)) {
          result = result.replace(normalized, maskToken(normalized));
        }
      }
    }
    return result;
  }

  public static Throwable sanitizeCause(Throwable cause, List<String> extraSecrets) {
    return sanitizeNode(cause, extraSecrets, 0);
  }

  private static Throwable sanitizeNode(Throwable t, List<String> extraSecrets, int depth) {
    if (t == null) {
      return null;
    }
    String msg = redact(t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName(), extraSecrets);
    Throwable inner = depth < MAX_CAUSE_DEPTH ? sanitizeNode(t.getCause(), extraSecrets, depth + 1) : null;
    RedactedCause sanitized = new RedactedCause(msg, t.getClass().getName(), inner);
    sanitized.setStackTrace(t.getStackTrace());
    return sanitized;
  }

  private static String replacePattern(Pattern pattern, String text, boolean keepPrefixGroup) {
    Matcher m = pattern.matcher(text);
    StringBuilder sb = new StringBuilder();
    while (m.find()) {
      String replacement =
          keepPrefixGroup ? m.group(1) + maskToken(m.group(2)) : maskToken(m.group(1));
      m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
    }
    m.appendTail(sb);
    return sb.toString();
  }

  private static final class RedactedCause extends Throwable {
    private final String originalType;

    RedactedCause(String message, String originalType, Throwable cause) {
      super(message, cause, false, true);
      this.originalType = originalType;
    }

    @Override
    public String toString() {
      return originalType + ": " + getMessage();
    }
  }
}
