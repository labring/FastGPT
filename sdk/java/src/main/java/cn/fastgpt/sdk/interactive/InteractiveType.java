package cn.fastgpt.sdk.interactive;

import com.fasterxml.jackson.annotation.JsonValue;

/**
 * Workflow human-in-the-loop flat interactive card variant identifier.
 */
public enum InteractiveType {
  USER_SELECT("userSelect"),
  USER_INPUT("userInput"),
  PAYMENT_PAUSE("paymentPause"),
  AGENT_ASK("agentAsk"),
  WORKFLOW_BUILDER_PREVIEW("workflowBuilderPreview"),
  UNKNOWN("unknown");

  private final String wireValue;

  InteractiveType(String wireValue) {
    this.wireValue = wireValue;
  }

  @JsonValue
  public String wireValue() {
    return wireValue;
  }

  public static InteractiveType fromWireValue(String value) {
    if (value == null || value.isBlank()) {
      return UNKNOWN;
    }
    String trimmed = value.trim();
    for (InteractiveType type : values()) {
      if (type.wireValue.equals(trimmed)) {
        return type;
      }
    }
    return UNKNOWN;
  }
}
