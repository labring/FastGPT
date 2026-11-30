package cn.fastgpt.sdk.generated.models;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.annotation.JsonValue;
import java.util.List;
import java.util.Objects;

/**
 * Dataset tag filter/entry supporting either a plain tag name or a structured tag/value pair.
 */
public sealed interface DatasetTagInput
    permits DatasetTagInput.NameTag, DatasetTagInput.KeyValueTag {

  static DatasetTagInput ofName(String tag) {
    return new NameTag(tag);
  }

  static DatasetTagInput ofKeyValue(String tag, String value) {
    return new KeyValueTag(tag, TagValue.ofString(value));
  }

  static DatasetTagInput ofKeyValue(String tag, double value) {
    return new KeyValueTag(tag, TagValue.ofNumber(value));
  }

  static DatasetTagInput ofKeyValue(String tag, List<String> values) {
    return new KeyValueTag(tag, TagValue.ofStrings(values));
  }

  static DatasetTagInput ofKeyValue(String tag, TagValue value) {
    return new KeyValueTag(tag, value);
  }

  final class NameTag implements DatasetTagInput {
    private final String value;

    public NameTag(String value) {
      this.value = Objects.requireNonNull(value, "value must not be null");
    }

    @JsonValue
    public String value() {
      return value;
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  final class KeyValueTag implements DatasetTagInput {
    @JsonProperty("tag")
    private final String tag;

    @JsonProperty("value")
    private final TagValue value;

    public KeyValueTag(String tag, TagValue value) {
      this.tag = Objects.requireNonNull(tag, "tag must not be null");
      this.value = Objects.requireNonNull(value, "value must not be null");
    }

    @JsonProperty("tag")
    public String tag() {
      return tag;
    }

    @JsonProperty("value")
    public TagValue value() {
      return value;
    }
  }

  /** Scalar or string-list tag value. */
  final class TagValue {
    private final Object raw;

    private TagValue(Object raw) {
      this.raw = Objects.requireNonNull(raw, "raw must not be null");
    }

    public static TagValue ofString(String value) {
      return new TagValue(value);
    }

    public static TagValue ofNumber(double value) {
      return new TagValue(value);
    }

    public static TagValue ofStrings(List<String> values) {
      return new TagValue(List.copyOf(values));
    }

    public static TagValue ofRaw(Object raw) {
      return new TagValue(raw);
    }

    @JsonValue
    public Object value() {
      return raw;
    }
  }
}
