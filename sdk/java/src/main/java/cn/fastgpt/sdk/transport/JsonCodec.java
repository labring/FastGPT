package cn.fastgpt.sdk.transport;

import cn.fastgpt.sdk.JsonField;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JavaType;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.databind.module.SimpleModule;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Type;
import java.util.Map;

/**
 * Shared Jackson codec configured for FastGPT tri-state {@link JsonField} semantics.
 */
public final class JsonCodec {
  private static final ObjectMapper MAPPER = createMapper();

  private JsonCodec() {}

  @SuppressWarnings({"unchecked", "rawtypes"})
  private static ObjectMapper createMapper() {
    ObjectMapper mapper = new ObjectMapper();
    mapper.configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);
    mapper.configure(SerializationFeature.FAIL_ON_EMPTY_BEANS, false);

    SimpleModule module = new SimpleModule("FastGPTJsonFieldModule");
    module.addSerializer((Class) JsonField.class, new JsonField.Serializer());
    module.addDeserializer((Class) JsonField.class, new JsonField.Deserializer());
    mapper.registerModule(module);

    mapper
        .configOverride(JsonField.class)
        .setInclude(
            JsonInclude.Value.construct(
                JsonInclude.Include.CUSTOM,
                JsonInclude.Include.ALWAYS,
                JsonField.MissingFilter.class,
                null));
    mapper
        .configOverride(Map.class)
        .setInclude(
            JsonInclude.Value.construct(
                JsonInclude.Include.NON_NULL, JsonInclude.Include.ALWAYS));
    mapper.setSerializationInclusion(JsonInclude.Include.NON_NULL);
    return mapper;
  }

  public static ObjectMapper mapper() {
    return MAPPER;
  }

  public static String writeValueAsString(Object value) throws JsonProcessingException {
    return MAPPER.writeValueAsString(value);
  }

  public static byte[] writeValueAsBytes(Object value) throws JsonProcessingException {
    return MAPPER.writeValueAsBytes(value);
  }

  public static JsonNode readTree(String json) throws JsonProcessingException {
    return MAPPER.readTree(json);
  }

  public static JsonNode readTree(byte[] bytes) throws IOException {
    return MAPPER.readTree(bytes);
  }

  public static JsonNode readTree(InputStream stream) throws IOException {
    return MAPPER.readTree(stream);
  }

  public static <T> T treeToValue(JsonNode node, Class<T> type) throws JsonProcessingException {
    return MAPPER.treeToValue(node, type);
  }

  public static <T> T treeToValue(JsonNode node, Type type) throws IOException {
    JavaType javaType = MAPPER.getTypeFactory().constructType(type);
    return MAPPER.readValue(MAPPER.treeAsTokens(node), javaType);
  }

  @SuppressWarnings("unchecked")
  public static Map<String, Object> toMap(Object value) {
    if (value == null) {
      return Map.of();
    }
    if (value instanceof Map<?, ?> map) {
      return (Map<String, Object>) map;
    }
    return MAPPER.convertValue(value, Map.class);
  }
}
