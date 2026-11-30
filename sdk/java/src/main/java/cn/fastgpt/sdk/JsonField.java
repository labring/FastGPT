package cn.fastgpt.sdk;

import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.databind.BeanProperty;
import com.fasterxml.jackson.databind.DeserializationContext;
import com.fasterxml.jackson.databind.JavaType;
import com.fasterxml.jackson.databind.JsonDeserializer;
import com.fasterxml.jackson.databind.JsonMappingException;
import com.fasterxml.jackson.databind.JsonSerializer;
import com.fasterxml.jackson.databind.SerializerProvider;
import com.fasterxml.jackson.databind.deser.ContextualDeserializer;
import com.fasterxml.jackson.databind.deser.std.StdDeserializer;
import com.fasterxml.jackson.databind.type.TypeFactory;
import java.io.IOException;
import java.util.Objects;
import java.util.Optional;
import java.util.function.Function;

/**
 * Tri-state optional container distinguishing an omitted JSON property ({@link #ofMissing()}),
 * an explicit JSON {@code null} ({@link #ofNull()}), and a concrete value ({@link #of(Object)}).
 *
 * @param <T> wrapped field value type
 */
public final class JsonField<T> {
  private enum State {
    MISSING,
    NULL,
    PRESENT
  }

  private static final JsonField<?> MISSING = new JsonField<>(State.MISSING, null);
  private static final JsonField<?> NULL = new JsonField<>(State.NULL, null);

  private final State state;
  private final T value;

  private JsonField(State state, T value) {
    this.state = state;
    this.value = value;
  }

  /** Returns a {@link JsonField} representing an omitted property. */
  @SuppressWarnings("unchecked")
  public static <T> JsonField<T> ofMissing() {
    return (JsonField<T>) MISSING;
  }

  /** Returns a {@link JsonField} representing an explicit JSON {@code null}. */
  @SuppressWarnings("unchecked")
  public static <T> JsonField<T> ofNull() {
    return (JsonField<T>) NULL;
  }

  /** Returns a {@link JsonField} wrapping {@code value}, or {@link #ofNull()} when {@code value} is {@code null}. */
  public static <T> JsonField<T> of(T value) {
    return value == null ? ofNull() : new JsonField<>(State.PRESENT, value);
  }

  /** Returns {@link #ofMissing()} when {@code value} is {@code null}, otherwise {@link #of(Object)}. */
  public static <T> JsonField<T> ofNullable(T value) {
    return value == null ? ofMissing() : of(value);
  }

  /** Returns {@code true} if the property is omitted and must not be serialized. */
  public boolean isMissing() {
    return state == State.MISSING;
  }

  /** Returns {@code true} if the property was explicitly set to {@code null}. */
  public boolean isNull() {
    return state == State.NULL;
  }

  /** Returns {@code true} if a non-null value is present. */
  public boolean isPresent() {
    return state == State.PRESENT;
  }

  /** Returns the wrapped value if present, or {@code null} otherwise. */
  public T getNullable() {
    return state == State.PRESENT ? value : null;
  }

  /** Returns an {@link Optional} containing the wrapped value when present. */
  public Optional<T> asOptional() {
    return state == State.PRESENT ? Optional.ofNullable(value) : Optional.empty();
  }

  /** Returns the wrapped value if present, otherwise returns {@code fallback}. */
  public T orElse(T fallback) {
    return state == State.PRESENT ? value : fallback;
  }

  /** Maps a present value while preserving {@code MISSING} and {@code NULL} states. */
  public <R> JsonField<R> map(Function<? super T, ? extends R> mapper) {
    Objects.requireNonNull(mapper, "mapper must not be null");
    if (state == State.MISSING) {
      return ofMissing();
    }
    if (state == State.NULL) {
      return ofNull();
    }
    return of(mapper.apply(value));
  }

  @Override
  public boolean equals(Object o) {
    if (this == o) {
      return true;
    }
    if (!(o instanceof JsonField<?> other)) {
      return false;
    }
    return state == other.state && Objects.equals(value, other.value);
  }

  @Override
  public int hashCode() {
    return Objects.hash(state, value);
  }

  @Override
  public String toString() {
    return switch (state) {
      case MISSING -> "JsonField.MISSING";
      case NULL -> "JsonField.NULL";
      case PRESENT -> "JsonField[" + value + "]";
    };
  }

  /**
   * Jackson {@code JsonInclude.Include.CUSTOM} value filter that suppresses {@link JsonField#ofMissing()}
   * while allowing {@link JsonField#ofNull()} and empty/zero present values to serialize.
   */
  public static final class MissingFilter {
    @Override
    public boolean equals(Object obj) {
      return obj == null || (obj instanceof JsonField<?> field && field.isMissing());
    }

    @Override
    public int hashCode() {
      return 0;
    }
  }

  /** Jackson serializer for {@link JsonField}. */
  public static final class Serializer extends JsonSerializer<JsonField<?>> {
    @Override
    public boolean isEmpty(SerializerProvider provider, JsonField<?> value) {
      return value == null || value.isMissing();
    }

    @Override
    public void serialize(JsonField<?> field, JsonGenerator gen, SerializerProvider serializers)
        throws IOException {
      if (field == null || field.isNull() || field.isMissing()) {
        gen.writeNull();
        return;
      }
      serializers.defaultSerializeValue(field.getNullable(), gen);
    }
  }

  /** Jackson contextual deserializer for {@link JsonField}. */
  public static final class Deserializer extends StdDeserializer<JsonField<?>>
      implements ContextualDeserializer {
    private final JavaType innerType;

    public Deserializer() {
      this(TypeFactory.unknownType());
    }

    private Deserializer(JavaType innerType) {
      super(JsonField.class);
      this.innerType = innerType;
    }

    @Override
    public JsonDeserializer<?> createContextual(DeserializationContext ctxt, BeanProperty property)
        throws JsonMappingException {
      JavaType wrapperType = property != null ? property.getType() : ctxt.getContextualType();
      JavaType resolvedInner =
          wrapperType != null && wrapperType.containedTypeCount() > 0
              ? wrapperType.containedType(0)
              : TypeFactory.unknownType();
      return new Deserializer(resolvedInner);
    }

    @Override
    public JsonField<?> getNullValue(DeserializationContext ctxt) {
      return JsonField.ofNull();
    }

    @Override
    public JsonField<?> getAbsentValue(DeserializationContext ctxt) {
      return JsonField.ofMissing();
    }

    @Override
    public JsonField<?> deserialize(JsonParser p, DeserializationContext ctxt) throws IOException {
      if (p.currentToken() == JsonToken.VALUE_NULL) {
        return JsonField.ofNull();
      }
      Object val = ctxt.readValue(p, innerType);
      return JsonField.of(val);
    }
  }
}
