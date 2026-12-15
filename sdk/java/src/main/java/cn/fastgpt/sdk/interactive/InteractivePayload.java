package cn.fastgpt.sdk.interactive;

import cn.fastgpt.sdk.transport.JsonCodec;
import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonValue;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Normalized flat FastGPT workflow interactive card payload.
 * Known variants populate {@link #userSelect()}, {@link #userInput()}, {@link #paymentPause()},
 * {@link #agentAsk()}, or {@link #workflowBuilderPreview()}; unrecognized or malformed payloads
 * degrade cleanly to {@link InteractiveType#UNKNOWN}.
 */
public final class InteractivePayload {
  public record UserSelectOption(String key, String value) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record UserSelectParams(
      String description, List<UserSelectOption> userSelectOptions, String userSelectedVal) {
    public UserSelectParams {
      userSelectOptions = userSelectOptions == null ? List.of() : List.copyOf(userSelectOptions);
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record UserInputParams(
      String description, List<Map<String, Object>> inputForm, Boolean submitted) {
    public UserInputParams {
      inputForm = inputForm == null ? List.of() : List.copyOf(inputForm);
    }

    /**
     * Read-only compatibility field derived by FastGPT when {@code status != "pending"}.
     *
     * @deprecated Use top-level {@link InteractivePayload#status()} instead.
     */
    @Deprecated
    @Override
    public Boolean submitted() {
      return submitted;
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record PaymentPauseParams(String description) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record InteractiveToolParams(String toolCallId, String arguments) {}

  private final InteractiveType type;
  private final String rawType;
  private final String interruptId;
  private final InteractiveCardStatus status;
  private final String rawStatus;
  private final Object typedParams;
  private final Map<String, Object> params;
  private final Map<String, Object> raw;

  private InteractivePayload(
      InteractiveType type,
      String rawType,
      String interruptId,
      InteractiveCardStatus status,
      String rawStatus,
      Object typedParams,
      Map<String, Object> params,
      Map<String, Object> raw) {
    this.type = type == null ? InteractiveType.UNKNOWN : type;
    this.rawType = rawType;
    this.interruptId = interruptId;
    this.status = status;
    this.rawStatus = rawStatus;
    this.typedParams = typedParams;
    this.params =
        params == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(params));
    this.raw = raw == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(raw));
  }

  public InteractiveType type() { return type; }
  public String rawType() { return rawType; }
  public String interruptId() { return interruptId; }
  public InteractiveCardStatus status() { return status; }
  public String rawStatus() { return rawStatus; }

  /**
   * Reports whether this interactive card is waiting for user input ({@code status} omitted on
   * non-streaming completions or equal to {@link InteractiveCardStatus#PENDING}).
   */
  public boolean isPending() {
    return status == null || status == InteractiveCardStatus.PENDING;
  }

  public UserSelectParams userSelect() {
    return typedParams instanceof UserSelectParams p ? p : null;
  }

  public UserInputParams userInput() {
    return typedParams instanceof UserInputParams p ? p : null;
  }

  public PaymentPauseParams paymentPause() {
    return typedParams instanceof PaymentPauseParams p ? p : null;
  }

  public InteractiveToolParams agentAsk() {
    return type == InteractiveType.AGENT_ASK && typedParams instanceof InteractiveToolParams p ? p : null;
  }

  public InteractiveToolParams workflowBuilderPreview() {
    return type == InteractiveType.WORKFLOW_BUILDER_PREVIEW
        && typedParams instanceof InteractiveToolParams p ? p : null;
  }

  /**
   * Returns the unmodifiable raw parameter map; for known variants prefer {@link #userSelect()},
   * {@link #userInput()}, {@link #paymentPause()}, {@link #agentAsk()}, or
   * {@link #workflowBuilderPreview()}.
   */
  public Map<String, Object> params() { return params; }
  public Map<String, Object> raw() { return raw; }

  public boolean isUserSelect() { return type == InteractiveType.USER_SELECT && typedParams != null; }
  public boolean isUserInput() { return type == InteractiveType.USER_INPUT && typedParams != null; }
  public boolean isPaymentPause() { return type == InteractiveType.PAYMENT_PAUSE && typedParams != null; }
  public boolean isAgentAsk() { return type == InteractiveType.AGENT_ASK && typedParams != null; }
  public boolean isWorkflowBuilderPreview() {
    return type == InteractiveType.WORKFLOW_BUILDER_PREVIEW && typedParams != null;
  }

  @JsonCreator
  public static InteractivePayload fromJson(Object raw) {
    return parse(raw);
  }

  @SuppressWarnings("unchecked")
  public static InteractivePayload parse(Object value) {
    if (value == null) return null;
    if (value instanceof InteractivePayload existing) return existing;
    Map<String, Object> map;
    if (value instanceof JsonNode node) {
      if (!node.isObject()) return null;
      map = JsonCodec.mapper().convertValue(node, Map.class);
    } else if (value instanceof Map<?, ?> rawMap) {
      map = (Map<String, Object>) rawMap;
    } else {
      return null;
    }

    String typeName = normalizeOptionalString(map.get("type"));
    if (typeName == null) return null;

    String interruptId = normalizeOptionalString(map.get("interruptId"));
    String rawStatus = normalizeOptionalString(map.get("status"));
    InteractiveCardStatus status = InteractiveCardStatus.fromWireValue(rawStatus);
    InteractiveType knownType = InteractiveType.fromWireValue(typeName);
    Map<String, Object> rawParams = asMap(map.get("params"));

    Object parsedParams = rawParams == null ? null : parseKnownParams(knownType, rawParams);
    if (parsedParams != null) {
      return new InteractivePayload(
          knownType, null, interruptId, status, rawStatus, parsedParams, rawParams, null);
    }

    // Non-known objects without a params object or non-empty interruptId are not interactive cards.
    if (knownType == InteractiveType.UNKNOWN && rawParams == null && interruptId == null) {
      return null;
    }
    return new InteractivePayload(
        InteractiveType.UNKNOWN, typeName, interruptId, status, rawStatus, null, rawParams, map);
  }

  private static Object parseKnownParams(InteractiveType type, Map<String, Object> rawParams) {
    return switch (type) {
      case USER_SELECT -> {
        List<UserSelectOption> options = parseUserSelectOptions(rawParams.get("userSelectOptions"));
        yield options == null
            ? null
            : new UserSelectParams(
                asString(rawParams.get("description")),
                options,
                asString(rawParams.get("userSelectedVal")));
      }
      case USER_INPUT -> {
        List<Map<String, Object>> form = parseInputFormList(rawParams.get("inputForm"));
        yield form == null
            ? null
            : new UserInputParams(
                asString(rawParams.get("description")),
                form,
                rawParams.get("submitted") instanceof Boolean b ? b : null);
      }
      case PAYMENT_PAUSE -> new PaymentPauseParams(asString(rawParams.get("description")));
      case AGENT_ASK, WORKFLOW_BUILDER_PREVIEW -> parseInteractiveToolParams(rawParams);
      case UNKNOWN -> null;
    };
  }

  @JsonValue
  public Map<String, Object> toWireJson() {
    if (type == InteractiveType.UNKNOWN && !raw.isEmpty()) return raw;
    Map<String, Object> wire = new LinkedHashMap<>();
    wire.put("type", type.wireValue());
    if (interruptId != null) wire.put("interruptId", interruptId);
    if (rawStatus != null) wire.put("status", rawStatus);
    Object wireParams =
        type == InteractiveType.UNKNOWN ? (params.isEmpty() ? null : params) : typedParams;
    if (wireParams != null) wire.put("params", wireParams);
    return wire;
  }

  private static String asString(Object value) {
    return value instanceof String s ? s : null;
  }

  private static String normalizeOptionalString(Object value) {
    if (!(value instanceof String s)) return null;
    String trimmed = s.trim();
    return trimmed.isEmpty() ? null : trimmed;
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> asMap(Object value) {
    return value instanceof Map<?, ?> m ? (Map<String, Object>) m : null;
  }

  private static List<UserSelectOption> parseUserSelectOptions(Object raw) {
    if (!(raw instanceof List<?> list)) return null;
    List<UserSelectOption> out = new ArrayList<>(list.size());
    for (Object item : list) {
      Map<String, Object> m = asMap(item);
      if (m == null || !(m.get("key") instanceof String k) || !(m.get("value") instanceof String v)) {
        return null;
      }
      out.add(new UserSelectOption(k, v));
    }
    return out;
  }

  private static List<Map<String, Object>> parseInputFormList(Object raw) {
    if (!(raw instanceof List<?> list)) return null;
    List<Map<String, Object>> out = new ArrayList<>(list.size());
    for (Object item : list) {
      Map<String, Object> m = asMap(item);
      if (m == null) return null;
      out.add(Collections.unmodifiableMap(new LinkedHashMap<>(m)));
    }
    return out;
  }

  private static InteractiveToolParams parseInteractiveToolParams(Map<String, Object> raw) {
    return raw.get("toolCallId") instanceof String id
            && !id.isEmpty()
            && raw.get("arguments") instanceof String args
        ? new InteractiveToolParams(id, args)
        : null;
  }
}
