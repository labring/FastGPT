package cn.fastgpt.sdk.interactive;

import com.fasterxml.jackson.annotation.JsonValue;

/**
 * Lifecycle status of a FastGPT workflow interactive card.
 */
public enum InteractiveCardStatus {
  PENDING("pending"),
  SUBMITTED("submitted"),
  EXPIRED("expired"),
  UNKNOWN("unknown");

  private final String wireValue;

  InteractiveCardStatus(String wireValue) {
    this.wireValue = wireValue;
  }

  @JsonValue
  public String wireValue() {
    return wireValue;
  }

  public static InteractiveCardStatus fromWireValue(String value) {
    if (value == null || value.isBlank()) {
      return null;
    }
    String trimmed = value.trim();
    for (InteractiveCardStatus status : values()) {
      if (status.wireValue.equals(trimmed)) {
        return status;
      }
    }
    return UNKNOWN;
  }
}
