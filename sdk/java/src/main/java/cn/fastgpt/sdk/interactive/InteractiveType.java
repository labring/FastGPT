package cn.fastgpt.sdk.interactive;

import com.fasterxml.jackson.annotation.JsonValue;

/**
 * Workflow human-in-the-loop pause payload variant identifier.
 */
public enum InteractiveType {
  USER_SELECT("userSelect"),
  USER_INPUT("userInput"),
  PAYMENT_PAUSE("paymentPause"),
  CHILDREN_INTERACTIVE("childrenInteractive"),
  TOOL_CHILDREN_INTERACTIVE("toolChildrenInteractive"),
  LOOP_INTERACTIVE("loopInteractive"),
  LOOP_RUN_INTERACTIVE("loopRunInteractive"),
  UNKNOWN("unknown");

  private final String wireValue;

  InteractiveType(String wireValue) {
    this.wireValue = wireValue;
  }

  @JsonValue
  public String wireValue() {
    return wireValue;
  }

  public boolean isNestedWrapper() {
    return this == CHILDREN_INTERACTIVE
        || this == TOOL_CHILDREN_INTERACTIVE
        || this == LOOP_INTERACTIVE
        || this == LOOP_RUN_INTERACTIVE;
  }

  public static InteractiveType fromWireValue(String value) {
    if (value == null || value.isBlank()) {
      return UNKNOWN;
    }
    for (InteractiveType type : values()) {
      if (type.wireValue.equals(value)) {
        return type;
      }
    }
    return UNKNOWN;
  }
}
