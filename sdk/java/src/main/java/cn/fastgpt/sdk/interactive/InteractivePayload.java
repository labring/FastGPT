package cn.fastgpt.sdk.interactive;

import cn.fastgpt.sdk.transport.JsonCodec;
import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonValue;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Normalized FastGPT workflow interactive pause payload.
 * Known variants populate {@link #userSelect()}, {@link #userInput()}, {@link #paymentPause()},
 * or {@link #nested()}; unrecognized or malformed payloads degrade cleanly to {@link InteractiveType#UNKNOWN}.
 */
public final class InteractivePayload {
  private static final int MAX_PARSE_DEPTH = 12;

  public record UserSelectOption(String key, String value) {}

  public record UserSelectParams(
      String description, List<UserSelectOption> userSelectOptions, String userSelectedVal) {
    public UserSelectParams {
      userSelectOptions = userSelectOptions == null ? List.of() : List.copyOf(userSelectOptions);
    }
  }

  public record UserInputParams(
      String description, List<Map<String, Object>> inputForm, Boolean submitted) {
    public UserInputParams {
      inputForm = inputForm == null ? List.of() : List.copyOf(inputForm);
    }
  }

  public record PaymentPauseParams(String description, Boolean continueRun) {}

  public record NestedParams(
      InteractivePayload childrenResponse, Map<String, Object> extra) {
    public NestedParams {
      extra = extra == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(extra));
    }
  }

  private final InteractiveType type;
  private final String rawType;
  private final UserSelectParams userSelect;
  private final UserInputParams userInput;
  private final PaymentPauseParams paymentPause;
  private final NestedParams nested;
  private final Map<String, Object> params;
  private final Map<String, Object> raw;

  private InteractivePayload(
      InteractiveType type,
      String rawType,
      UserSelectParams userSelect,
      UserInputParams userInput,
      PaymentPauseParams paymentPause,
      NestedParams nested,
      Map<String, Object> params,
      Map<String, Object> raw) {
    this.type = type == null ? InteractiveType.UNKNOWN : type;
    this.rawType = rawType;
    this.userSelect = userSelect;
    this.userInput = userInput;
    this.paymentPause = paymentPause;
    this.nested = nested;
    this.params =
        params == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(params));
    this.raw = raw == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(raw));
  }

  public InteractiveType type() {
    return type;
  }

  public String rawType() {
    return rawType;
  }

  public UserSelectParams userSelect() {
    return userSelect;
  }

  public UserInputParams userInput() {
    return userInput;
  }

  public PaymentPauseParams paymentPause() {
    return paymentPause;
  }

  public NestedParams nested() {
    return nested;
  }

  public Map<String, Object> params() {
    return params;
  }

  public Map<String, Object> raw() {
    return raw;
  }

  public boolean isUserSelect() {
    return type == InteractiveType.USER_SELECT && userSelect != null;
  }

  public boolean isUserInput() {
    return type == InteractiveType.USER_INPUT && userInput != null;
  }

  public boolean isPaymentPause() {
    return type == InteractiveType.PAYMENT_PAUSE && paymentPause != null;
  }

  /**
   * Unwraps nested sub-workflow or loop wrappers ({@code childrenResponse}) to return
   * the innermost interactive payload requiring user response.
   */
  public InteractivePayload unwrap() {
    InteractivePayload current = this;
    for (int i = 0; i < 10; i++) {
      if (current.nested != null && current.nested.childrenResponse() != null) {
        current = current.nested.childrenResponse();
        continue;
      }
      Object child = current.params.get("childrenResponse");
      if (child != null) {
        InteractivePayload parsed = parse(child);
        if (parsed != null) {
          current = parsed;
          continue;
        }
      }
      return current;
    }
    return current;
  }

  @JsonCreator
  public static InteractivePayload fromJson(Object raw) {
    return parse(raw);
  }

  public static InteractivePayload parse(Object raw) {
    return parse(raw, MAX_PARSE_DEPTH);
  }

  @SuppressWarnings("unchecked")
  static InteractivePayload parse(Object value, int maxDepth) {
    if (value == null || maxDepth < 0) {
      return null;
    }
    if (value instanceof InteractivePayload existing) {
      return existing;
    }
    Map<String, Object> map;
    if (value instanceof JsonNode node) {
      if (!node.isObject()) {
        return null;
      }
      map = JsonCodec.mapper().convertValue(node, Map.class);
    } else if (value instanceof Map<?, ?> rawMap) {
      map = (Map<String, Object>) rawMap;
    } else {
      return null;
    }

    Object typeRaw = map.get("type");
    if (!(typeRaw instanceof String typeName) || typeName.isBlank()) {
      return null;
    }
    InteractiveType knownType = InteractiveType.fromWireValue(typeName);
    Map<String, Object> rawParams = asMap(map.get("params"));

    if (knownType == InteractiveType.USER_SELECT && rawParams != null) {
      List<UserSelectOption> options = parseUserSelectOptions(rawParams.get("userSelectOptions"));
      if (options != null) {
        String description = rawParams.get("description") instanceof String s ? s : null;
        String selectedVal = rawParams.get("userSelectedVal") instanceof String s ? s : null;
        return new InteractivePayload(
            InteractiveType.USER_SELECT,
            null,
            new UserSelectParams(description, options, selectedVal),
            null,
            null,
            null,
            rawParams,
            null);
      }
    }

    if (knownType == InteractiveType.USER_INPUT && rawParams != null) {
      List<Map<String, Object>> form = parseInputFormList(rawParams.get("inputForm"));
      if (form != null) {
        String description = rawParams.get("description") instanceof String s ? s : null;
        Boolean submitted = rawParams.get("submitted") instanceof Boolean b ? b : null;
        return new InteractivePayload(
            InteractiveType.USER_INPUT,
            null,
            null,
            new UserInputParams(description, form, submitted),
            null,
            null,
            rawParams,
            null);
      }
    }

    if (knownType == InteractiveType.PAYMENT_PAUSE && rawParams != null) {
      String description = rawParams.get("description") instanceof String s ? s : null;
      Boolean continueRun = rawParams.get("continue") instanceof Boolean b ? b : null;
      return new InteractivePayload(
          InteractiveType.PAYMENT_PAUSE,
          null,
          null,
          null,
          new PaymentPauseParams(description, continueRun),
          null,
          rawParams,
          null);
    }

    if (knownType.isNestedWrapper() && rawParams != null) {
      InteractivePayload child = parse(rawParams.get("childrenResponse"), maxDepth - 1);
      if (child != null) {
        return new InteractivePayload(
            knownType,
            null,
            null,
            null,
            null,
            new NestedParams(child, rawParams),
            rawParams,
            null);
      }
    }

    if (knownType == InteractiveType.UNKNOWN && "unknown".equals(typeName)) {
      String rawType = map.get("rawType") instanceof String s ? s : null;
      Map<String, Object> rawObj = asMap(map.get("raw"));
      if (rawType != null && rawObj != null) {
        return new InteractivePayload(
            InteractiveType.UNKNOWN, rawType, null, null, null, null, rawParams, rawObj);
      }
    }

    return new InteractivePayload(
        InteractiveType.UNKNOWN, typeName, null, null, null, null, rawParams, map);
  }

  @JsonValue
  public Map<String, Object> toWireJson() {
    if (type == InteractiveType.UNKNOWN && !raw.isEmpty()) {
      return raw;
    }
    Map<String, Object> wire = new LinkedHashMap<>();
    wire.put("type", type.wireValue());
    if (type == InteractiveType.UNKNOWN && rawType != null && !rawType.isEmpty()) {
      wire.put("rawType", rawType);
    }
    switch (type) {
      case USER_SELECT -> {
        if (userSelect != null) {
          Map<String, Object> p = new LinkedHashMap<>();
          if (userSelect.description() != null && !userSelect.description().isEmpty()) {
            p.put("description", userSelect.description());
          }
          p.put("userSelectOptions", userSelect.userSelectOptions());
          if (userSelect.userSelectedVal() != null && !userSelect.userSelectedVal().isEmpty()) {
            p.put("userSelectedVal", userSelect.userSelectedVal());
          }
          wire.put("params", p);
        }
      }
      case USER_INPUT -> {
        if (userInput != null) {
          Map<String, Object> p = new LinkedHashMap<>();
          if (userInput.description() != null && !userInput.description().isEmpty()) {
            p.put("description", userInput.description());
          }
          p.put("inputForm", userInput.inputForm());
          if (userInput.submitted() != null) {
            p.put("submitted", userInput.submitted());
          }
          wire.put("params", p);
        }
      }
      case PAYMENT_PAUSE -> {
        if (paymentPause != null) {
          Map<String, Object> p = new LinkedHashMap<>();
          if (paymentPause.description() != null && !paymentPause.description().isEmpty()) {
            p.put("description", paymentPause.description());
          }
          if (paymentPause.continueRun() != null) {
            p.put("continue", paymentPause.continueRun());
          }
          wire.put("params", p);
        }
      }
      case CHILDREN_INTERACTIVE,
          TOOL_CHILDREN_INTERACTIVE,
          LOOP_INTERACTIVE,
          LOOP_RUN_INTERACTIVE -> {
        Map<String, Object> p = new LinkedHashMap<>(params);
        if (nested != null && nested.childrenResponse() != null) {
          p.put("childrenResponse", nested.childrenResponse().toWireJson());
        }
        wire.put("params", p);
      }
      default -> {
        if (!params.isEmpty()) {
          wire.put("params", params);
        }
      }
    }
    return wire;
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> asMap(Object value) {
    if (value instanceof Map<?, ?> m) {
      return (Map<String, Object>) m;
    }
    return null;
  }

  private static List<UserSelectOption> parseUserSelectOptions(Object raw) {
    if (!(raw instanceof List<?> list)) {
      return null;
    }
    List<UserSelectOption> out = new ArrayList<>(list.size());
    for (Object item : list) {
      Map<String, Object> m = asMap(item);
      if (m == null) {
        return null;
      }
      if (!(m.get("key") instanceof String key) || !(m.get("value") instanceof String val)) {
        return null;
      }
      out.add(new UserSelectOption(key, val));
    }
    return out;
  }

  private static List<Map<String, Object>> parseInputFormList(Object raw) {
    if (!(raw instanceof List<?> list)) {
      return null;
    }
    List<Map<String, Object>> out = new ArrayList<>(list.size());
    for (Object item : list) {
      Map<String, Object> m = asMap(item);
      if (m == null) {
        return null;
      }
      out.add(Collections.unmodifiableMap(new LinkedHashMap<>(m)));
    }
    return out;
  }
}
