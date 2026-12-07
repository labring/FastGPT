package cn.fastgpt.sdk;

import java.util.Objects;

/**
 * Caller identity context attached automatically to FastGPT API requests.
 * {@code customUid} and {@code authProxy} are strictly mutually exclusive.
 */
public final class Identity {
  private final String customUid;
  private final AuthProxy authProxy;

  private Identity(String customUid, AuthProxy authProxy) {
    this.customUid = customUid;
    this.authProxy = authProxy;
  }

  /** Constructs an {@link Identity} scoped to an external end-user ID ({@code customUid}). */
  public static Identity customUid(String customUid) {
    if (customUid == null || customUid.trim().isEmpty()) {
      throw new IllegalArgumentException("Identity customUid must not be blank");
    }
    return new Identity(customUid, null);
  }

  /** Constructs an {@link Identity} acting on behalf of a team member via {@link AuthProxy}. */
  public static Identity authProxy(AuthProxy authProxy) {
    if (authProxy == null) {
      throw new IllegalArgumentException("Identity authProxy must not be null");
    }
    return new Identity(null, authProxy);
  }

  public String customUid() {
    return customUid;
  }

  public AuthProxy authProxy() {
    return authProxy;
  }

  @Override
  public boolean equals(Object o) {
    if (this == o) {
      return true;
    }
    if (!(o instanceof Identity other)) {
      return false;
    }
    return Objects.equals(customUid, other.customUid) && Objects.equals(authProxy, other.authProxy);
  }

  @Override
  public int hashCode() {
    return Objects.hash(customUid, authProxy);
  }
}
