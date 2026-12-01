package cn.fastgpt.sdk;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.Objects;

/**
 * Identifies a FastGPT team member on whose behalf a personal API key acts.
 * {@code tmbId} and {@code username} are mutually exclusive.
 */
@JsonInclude(JsonInclude.Include.NON_EMPTY)
public final class AuthProxy {
  private final String tmbId;
  private final String username;

  private AuthProxy(String tmbId, String username) {
    this.tmbId = tmbId;
    this.username = username;
  }

  /** Creates an {@link AuthProxy} targeting a team member ID ({@code tmbId}). */
  public static AuthProxy byTmbId(String tmbId) {
    String trimmed = tmbId == null ? "" : tmbId.trim();
    if (trimmed.isEmpty()) {
      throw new IllegalArgumentException("AuthProxy tmbId must not be blank");
    }
    return new AuthProxy(trimmed, null);
  }

  /** Creates an {@link AuthProxy} targeting a team member username. */
  public static AuthProxy byUsername(String username) {
    String trimmed = username == null ? "" : username.trim();
    if (trimmed.isEmpty()) {
      throw new IllegalArgumentException("AuthProxy username must not be blank");
    }
    return new AuthProxy(null, trimmed);
  }

  @JsonProperty("tmbId")
  public String tmbId() {
    return tmbId;
  }

  @JsonProperty("username")
  public String username() {
    return username;
  }

  @Override
  public boolean equals(Object o) {
    if (this == o) {
      return true;
    }
    if (!(o instanceof AuthProxy other)) {
      return false;
    }
    return Objects.equals(tmbId, other.tmbId) && Objects.equals(username, other.username);
  }

  @Override
  public int hashCode() {
    return Objects.hash(tmbId, username);
  }

  @Override
  public String toString() {
    return tmbId != null ? "AuthProxy[tmbId=" + tmbId + "]" : "AuthProxy[username=" + username + "]";
  }
}
