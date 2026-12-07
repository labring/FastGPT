package cn.fastgpt.sdk.generated.models;

import cn.fastgpt.sdk.AuthProxy;
import com.fasterxml.jackson.annotation.JsonValue;
import java.util.Objects;

/**
 * Identity proxy parameter accepting either a structured {@link AuthProxy} or a raw JSON string.
 */
public final class AuthProxyInput {
  private final Object value;

  private AuthProxyInput(Object value) {
    this.value = Objects.requireNonNull(value, "value must not be null");
  }

  public static AuthProxyInput of(AuthProxy authProxy) {
    return new AuthProxyInput(authProxy);
  }

  public static AuthProxyInput ofTmbId(String tmbId) {
    return new AuthProxyInput(AuthProxy.byTmbId(tmbId));
  }

  public static AuthProxyInput ofUsername(String username) {
    return new AuthProxyInput(AuthProxy.byUsername(username));
  }

  public static AuthProxyInput ofRaw(String raw) {
    return new AuthProxyInput(raw);
  }

  @JsonValue
  public Object value() {
    return value;
  }
}
