import type {
  IrContextCarrier,
  IrMultipartMode,
  IrOperation,
  IrProperty,
  IrRequestContentType,
  IrResourceNode,
  IrResponseMode,
  IrSchema,
  SdkIrDocument
} from './irTypes';
import { splitArrayAndLegacyNumberUnion } from './schemaNormalizer';

const JAVA_KEYWORDS = new Set<string>([
  'abstract',
  'assert',
  'boolean',
  'break',
  'byte',
  'case',
  'catch',
  'char',
  'class',
  'const',
  'continue',
  'default',
  'do',
  'double',
  'else',
  'enum',
  'extends',
  'false',
  'final',
  'finally',
  'float',
  'for',
  'goto',
  'if',
  'implements',
  'import',
  'instanceof',
  'int',
  'interface',
  'long',
  'native',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'short',
  'static',
  'strictfp',
  'super',
  'switch',
  'synchronized',
  'this',
  'throw',
  'throws',
  'transient',
  'true',
  'try',
  'void',
  'volatile',
  'while',
  'var',
  'record',
  'sealed',
  'permits',
  'yield',
  '_'
]);

const RESERVED_METHOD_NAMES = new Set<string>([
  'builder',
  'toBuilder',
  'build',
  'equals',
  'hashCode',
  'toString',
  'getClass',
  'notify',
  'notifyAll',
  'wait',
  'clone',
  'finalize',
  'additionalProperties',
  'rawJson',
  'multipartFileValue'
]);

const capitalize = (word: string): string =>
  word.length === 0 ? '' : `${word[0]!.toUpperCase()}${word.slice(1)}`;

const lowercaseFirst = (word: string): string =>
  word.length === 0 ? '' : `${word[0]!.toLowerCase()}${word.slice(1)}`;

const splitSegments = (input: string): string[] => {
  const spaced = input
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim();
  return spaced.length === 0 ? [] : spaced.split(/\s+/);
};

export const toJavaPascalCase = (input: string): string =>
  splitSegments(input)
    .map((seg) => capitalize(seg.toLowerCase()))
    .join('');

const toJavaRawCamelCase = (input: string): string => {
  const pascal = toJavaPascalCase(input);
  return pascal.length === 0 ? 'value' : lowercaseFirst(pascal);
};

const toJavaIdentifier = (rawName: string, usedNames: Set<string>): string => {
  const hasLeadingUnderscore = rawName.startsWith('_');
  const trimmed = hasLeadingUnderscore ? rawName.replace(/^_+/, '') : rawName;
  let candidate = toJavaRawCamelCase(trimmed);
  if (/^[0-9]/.test(candidate)) {
    candidate = `f${candidate}`;
  }
  if (
    hasLeadingUnderscore ||
    JAVA_KEYWORDS.has(candidate) ||
    RESERVED_METHOD_NAMES.has(candidate)
  ) {
    candidate = `${candidate}_`;
  }
  let resolved = candidate;
  let idx = 2;
  while (
    usedNames.has(resolved) ||
    JAVA_KEYWORDS.has(resolved) ||
    RESERVED_METHOD_NAMES.has(resolved)
  ) {
    resolved = `${candidate}${idx}`;
    idx += 1;
  }
  usedNames.add(resolved);
  return resolved;
};

const toJavaRequestTypeName = (irReqName: string): string =>
  irReqName.endsWith('Req') ? `${irReqName.slice(0, -3)}Params` : `${irReqName}Params`;

const toJavaStringLiteral = (value: string): string =>
  JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

const escapeJavadoc = (raw: string): string =>
  raw
    .replace(/\*\//g, '*&#47;')
    .replace(/\/\*/g, '&#47;*')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/^(\s*)@/gm, '$1&#64;');

const formatJavadoc = (
  lines: Array<string | undefined>,
  options?: { indent?: string; deprecated?: boolean }
): string => {
  const indent = options?.indent ?? '';
  const cleaned = lines
    .flatMap((line) => (line ? line.split('\n') : []))
    .map((line) => escapeJavadoc(line.trim()))
    .filter((line) => line.length > 0);
  if (cleaned.length === 0 && !options?.deprecated) {
    return '';
  }
  const bodyLines = cleaned.map((line) => `${indent} * ${line}`);
  if (options?.deprecated) {
    bodyLines.push(`${indent} * @deprecated Deprecated endpoint or field.`);
  }
  return [`${indent}/**`, ...bodyLines, `${indent} */`].join('\n') + '\n';
};

const splitNullableUnion = (
  variants: IrSchema[]
): { isNullable: boolean; nonNullVariants: IrSchema[] } => {
  const nonNullVariants: IrSchema[] = [];
  let isNullable = false;
  for (const variant of variants) {
    if (variant.kind === 'primitive' && variant.type === 'null') {
      isNullable = true;
    } else {
      nonNullVariants.push(variant);
    }
  }
  return { isNullable, nonNullVariants };
};

const isNullableSchema = (schema: IrSchema): boolean => {
  if (schema.kind === 'primitive' && schema.type === 'null') {
    return true;
  }
  if (schema.kind === 'union') {
    return schema.variants.some((v) => v.kind === 'primitive' && v.type === 'null');
  }
  return false;
};

const isAuthProxyBodyUnion = (schema: IrSchema): boolean => {
  if (schema.kind !== 'union' || schema.variants.length !== 2) return false;
  const keys = schema.variants
    .map((v) =>
      v.kind === 'object' && v.properties.length === 1 ? v.properties[0]!.name : undefined
    )
    .sort();
  return keys[0] === 'tmbId' && keys[1] === 'username';
};

const isAuthProxyQueryUnion = (schema: IrSchema): boolean => {
  if (schema.kind !== 'union' || schema.variants.length !== 3) return false;
  const hasTmb = schema.variants.some(
    (v) => v.kind === 'object' && v.properties.length === 1 && v.properties[0]!.name === 'tmbId'
  );
  const hasUser = schema.variants.some(
    (v) => v.kind === 'object' && v.properties.length === 1 && v.properties[0]!.name === 'username'
  );
  const hasStr = schema.variants.some((v) => v.kind === 'primitive' && v.type === 'string');
  return hasTmb && hasUser && hasStr;
};

const isDatasetTagUnion = (schema: IrSchema): boolean => {
  if (schema.kind !== 'union' || schema.variants.length !== 2) return false;
  const hasString = schema.variants.some((v) => v.kind === 'primitive' && v.type === 'string');
  const hasTagObj = schema.variants.some(
    (v) =>
      v.kind === 'object' &&
      v.properties.some((p) => p.name === 'tag') &&
      v.properties.some((p) => p.name === 'value')
  );
  return hasString && hasTagObj;
};

const isChatMessagesUnion = (schema: IrSchema): boolean => {
  if (schema.kind !== 'union' || schema.variants.length < 4) return false;
  return schema.variants.every(
    (v) =>
      v.kind === 'object' &&
      v.properties.some(
        (p) =>
          p.name === 'role' && p.schema.kind === 'literal' && typeof p.schema.value === 'string'
      )
  );
};

const isAllStringLike = (variants: IrSchema[]): boolean =>
  variants.every(
    (v) =>
      (v.kind === 'primitive' && v.type === 'string') ||
      (v.kind === 'literal' && typeof v.value === 'string') ||
      (v.kind === 'enum' && v.values.every((x) => typeof x === 'string'))
  );

const isAllNumeric = (variants: IrSchema[]): boolean =>
  variants.every(
    (v) =>
      (v.kind === 'primitive' && (v.type === 'integer' || v.type === 'number')) ||
      (v.kind === 'literal' && typeof v.value === 'number') ||
      (v.kind === 'enum' && v.values.every((x) => typeof x === 'number'))
  );

const isAllInteger = (variants: IrSchema[]): boolean =>
  variants.every(
    (v) =>
      (v.kind === 'primitive' && v.type === 'integer') ||
      (v.kind === 'literal' && typeof v.value === 'number' && Number.isInteger(v.value)) ||
      (v.kind === 'enum' && v.values.every((x) => typeof x === 'number' && Number.isInteger(x)))
  );

const formatAllowedNote = (schema: IrSchema): string | undefined => {
  if (schema.kind === 'enum') {
    return `Allowed values: ${schema.values.map((v) => JSON.stringify(v)).join(', ')}.`;
  }
  if (schema.kind === 'literal') {
    return `Fixed value: ${JSON.stringify(schema.value)}.`;
  }
  return undefined;
};

type NestedTypeContext = {
  direction: 'input' | 'output';
  rootScopeClasses: string[];
  usedClassNames: Set<string>;
  sharedFiles: Map<string, string>;
};

const reserveNestedClassName = (preferred: string, used: Set<string>): string => {
  let base = toJavaPascalCase(preferred);
  if (base.length === 0) base = 'NestedModel';
  if (/^[0-9]/.test(base)) base = `Model${base}`;
  if (JAVA_KEYWORDS.has(base.toLowerCase())) base = `${base}Model`;
  let candidate = base;
  let idx = 2;
  while (used.has(candidate)) {
    candidate = `${base}${idx}`;
    idx += 1;
  }
  used.add(candidate);
  return candidate;
};

const indentLines = (block: string, spaces: number): string => {
  const pad = ' '.repeat(spaces);
  return block
    .split('\n')
    .map((line) => (line.length === 0 ? '' : `${pad}${line}`))
    .join('\n');
};

const resolvePrimitiveJavaType = (schema: Extract<IrSchema, { kind: 'primitive' }>): string => {
  switch (schema.type) {
    case 'string':
      return 'String';
    case 'integer':
      return 'Long';
    case 'number':
      return 'Double';
    case 'boolean':
      return 'Boolean';
    case 'null':
      return 'Object';
  }
};

const resolveLiteralJavaType = (schema: Extract<IrSchema, { kind: 'literal' }>): string => {
  if (typeof schema.value === 'boolean') return 'Boolean';
  if (typeof schema.value === 'number') return Number.isInteger(schema.value) ? 'Long' : 'Double';
  return 'String';
};

const renderLiteralExpr = (value: string | number | boolean): string => {
  if (typeof value === 'boolean') return value ? 'Boolean.TRUE' : 'Boolean.FALSE';
  if (typeof value === 'number') return Number.isInteger(value) ? `${value}L` : `${value}D`;
  return toJavaStringLiteral(value);
};

const resolveEnumJavaType = (schema: Extract<IrSchema, { kind: 'enum' }>): string => {
  if (schema.values.length === 0) return 'String';
  if (schema.values.every((v) => typeof v === 'string')) return 'String';
  if (schema.values.every((v) => typeof v === 'number' && Number.isInteger(v))) return 'Long';
  if (schema.values.every((v) => typeof v === 'number')) return 'Double';
  if (schema.values.every((v) => typeof v === 'boolean')) return 'Boolean';
  return 'Object';
};

const emitSharedAuthProxyInput = (sharedFiles: Map<string, string>): void => {
  if (sharedFiles.has('models/AuthProxyInput.java')) return;
  const code = `package cn.fastgpt.sdk.generated.models;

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
`;
  sharedFiles.set('models/AuthProxyInput.java', code);
};

const emitSharedDatasetTagInput = (sharedFiles: Map<string, string>): void => {
  if (sharedFiles.has('models/DatasetTagInput.java')) return;
  const code = `package cn.fastgpt.sdk.generated.models;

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
`;
  sharedFiles.set('models/DatasetTagInput.java', code);
};

const emitSharedChatMessage = (sharedFiles: Map<string, string>): void => {
  if (sharedFiles.has('models/ChatMessage.java')) return;
  const code = `package cn.fastgpt.sdk.generated.models;

import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.annotation.JsonValue;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Chat completion message union supporting system, user, assistant, tool, and custom role entries.
 */
public sealed interface ChatMessage
    permits ChatMessage.RoleMessage, ChatMessage.RawMessage {

  static ChatMessage system(String content) {
    return new RoleMessage("system", content, null, null);
  }

  static ChatMessage user(String content) {
    return new RoleMessage("user", content, null, null);
  }

  static ChatMessage user(List<Map<String, Object>> parts) {
    return new RoleMessage("user", parts, null, null);
  }

  static ChatMessage assistant(String content) {
    return new RoleMessage("assistant", content, null, null);
  }

  static ChatMessage assistant(String content, String reasoningText) {
    return new RoleMessage("assistant", content, null, reasoningText);
  }

  static ChatMessage tool(String toolCallId, String content) {
    return new RoleMessage("tool", content, toolCallId, null);
  }

  static ChatMessage raw(Map<String, Object> fields) {
    return new RawMessage(fields);
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  final class RoleMessage implements ChatMessage {
    @JsonProperty("role")
    private final String role;

    @JsonProperty("content")
    private final Object content;

    @JsonProperty("tool_call_id")
    private final String toolCallId;

    @JsonProperty("reasoning_text")
    private final String reasoningText;

    private final Map<String, Object> extra = new LinkedHashMap<>();

    public RoleMessage(String role, Object content, String toolCallId, String reasoningText) {
      this.role = Objects.requireNonNull(role, "role must not be null");
      this.content = content;
      this.toolCallId = toolCallId;
      this.reasoningText = reasoningText;
    }

    @JsonProperty("role")
    public String role() {
      return role;
    }

    @JsonProperty("content")
    public Object content() {
      return content;
    }

    @JsonProperty("tool_call_id")
    public String toolCallId() {
      return toolCallId;
    }

    @JsonProperty("reasoning_text")
    public String reasoningText() {
      return reasoningText;
    }

    public RoleMessage withExtra(String key, Object value) {
      if (key != null && !key.isBlank()) {
        this.extra.put(key, value);
      }
      return this;
    }

    @JsonAnyGetter
    public Map<String, Object> extra() {
      return Collections.unmodifiableMap(extra);
    }
  }

  final class RawMessage implements ChatMessage {
    private final Map<String, Object> value;

    public RawMessage(Map<String, Object> value) {
      this.value =
          value == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(value));
    }

    @JsonValue
    public Map<String, Object> value() {
      return value;
    }
  }
}
`;
  sharedFiles.set('models/ChatMessage.java', code);
};

type OutputLiteralMatch = {
  key: string;
  value: string | number | boolean;
};

const DISCRIMINATOR_KEY_PRIORITY = [
  'type',
  'action',
  'obj',
  'role',
  'mode',
  'sourceType',
  'status',
  'kind'
];

const formatLiteralCheckExpr = ({ key, value }: OutputLiteralMatch): string => {
  const pathExpr = `rawJson.path(${toJavaStringLiteral(key)})`;
  if (typeof value === 'string') {
    return `${toJavaStringLiteral(value)}.equals(${pathExpr}.asText(""))`;
  }
  if (typeof value === 'boolean') {
    return `${pathExpr}.isBoolean() && ${pathExpr}.asBoolean() == ${value}`;
  }
  return `${pathExpr}.isNumber() && ${pathExpr}.asDouble() == ${value}`;
};

const classifyScalarJsonKind = (
  schema: IrSchema
): 'string' | 'numOrBool' | 'array' | 'object' | undefined => {
  const unwrapped =
    schema.kind === 'union' ? splitNullableUnion(schema.variants).nonNullVariants : [schema];
  if (unwrapped.length === 0) return undefined;
  if (isAllStringLike(unwrapped)) return 'string';
  if (
    unwrapped.every(
      (v) =>
        (v.kind === 'primitive' &&
          (v.type === 'number' || v.type === 'integer' || v.type === 'boolean')) ||
        (v.kind === 'literal' && (typeof v.value === 'number' || typeof v.value === 'boolean')) ||
        (v.kind === 'enum' &&
          v.values.every((x) => typeof x === 'number' || typeof x === 'boolean'))
    )
  ) {
    return 'numOrBool';
  }
  if (unwrapped.every((v) => v.kind === 'array' || v.kind === 'tuple')) return 'array';
  if (unwrapped.every((v) => v.kind === 'object' || v.kind === 'record')) return 'object';
  return undefined;
};

const buildObjectVariantMatchExpr = ({
  variant,
  allObjectVariants
}: {
  variant: Extract<IrSchema, { kind: 'object' }>;
  allObjectVariants: Array<Extract<IrSchema, { kind: 'object' }>>;
}): { methodSuffixHint: string; predicateExpr: string } => {
  const ownLiterals: OutputLiteralMatch[] = variant.properties
    .filter((p) => p.schema.kind === 'literal')
    .map((p) => ({
      key: p.name,
      value: (p.schema as Extract<IrSchema, { kind: 'literal' }>).value
    }))
    .sort((a, b) => {
      const ia = DISCRIMINATOR_KEY_PRIORITY.indexOf(a.key);
      const ib = DISCRIMINATOR_KEY_PRIORITY.indexOf(b.key);
      const pa = ia === -1 ? 999 : ia;
      const pb = ib === -1 ? 999 : ib;
      return pa !== pb ? pa - pb : a.key.localeCompare(b.key);
    });

  const priorityLiterals = ownLiterals.filter((l) => DISCRIMINATOR_KEY_PRIORITY.includes(l.key));
  const suffixParts = (priorityLiterals.length > 0 ? priorityLiterals : ownLiterals).map((l) =>
    toJavaPascalCase(String(l.value))
  );
  const methodSuffixHint = suffixParts.filter(Boolean).join('');

  const literalsByKey = new Map<string, Map<string, OutputLiteralMatch>>();
  for (const ov of allObjectVariants) {
    for (const p of ov.properties) {
      if (p.schema.kind !== 'literal') continue;
      let valMap = literalsByKey.get(p.name);
      if (!valMap) {
        valMap = new Map();
        literalsByKey.set(p.name, valMap);
      }
      valMap.set(JSON.stringify(p.schema.value), { key: p.name, value: p.schema.value });
    }
  }

  const allReqCounts = new Map<string, number>();
  for (const ov of allObjectVariants) {
    for (const p of ov.properties) {
      if (p.required && p.schema.kind !== 'never') {
        allReqCounts.set(p.name, (allReqCounts.get(p.name) ?? 0) + 1);
      }
    }
  }
  const universalReqKeys = new Set<string>(
    [...allReqCounts.entries()]
      .filter(([, count]) => count === allObjectVariants.length)
      .map(([name]) => name)
  );

  const checks: string[] = ['rawJson != null', 'rawJson.isObject()'];
  const ownLitMap = new Map(ownLiterals.map((l) => [l.key, l]));

  for (const lit of ownLiterals) {
    checks.push(formatLiteralCheckExpr(lit));
  }

  // Exclude sibling literal values on discriminator keys that this variant does not pin
  for (const [key, litValues] of literalsByKey.entries()) {
    if (ownLitMap.has(key)) continue;
    const ownProp = variant.properties.find((p) => p.name === key);
    for (const sibLit of litValues.values()) {
      const ownAllowsLit =
        ownProp !== undefined &&
        ownProp.schema.kind === 'enum' &&
        ownProp.schema.values.includes(sibLit.value);
      if (!ownAllowsLit) {
        checks.push(`!(${formatLiteralCheckExpr(sibLit)})`);
      }
    }
  }

  // Require keys specific to this variant (not universally required across every branch)
  const ownNonUniversalReqs = variant.properties
    .filter((p) => p.required && p.schema.kind !== 'never' && !universalReqKeys.has(p.name))
    .map((p) => p.name);
  for (const key of ownNonUniversalReqs) {
    checks.push(`rawJson.has(${toJavaStringLiteral(key)})`);
  }

  // If siblings share identical literal + non-universal required keys, distinguish by scalar JSON type
  const ownSig = JSON.stringify({
    lits: ownLiterals,
    reqs: [...ownNonUniversalReqs].sort()
  });
  const matchingSiblings = allObjectVariants.filter((ov) => {
    if (ov === variant) return false;
    const sibLits = ov.properties
      .filter((p) => p.schema.kind === 'literal')
      .map((p) => ({
        key: p.name,
        value: (p.schema as Extract<IrSchema, { kind: 'literal' }>).value
      }))
      .sort((a, b) => {
        const ia = DISCRIMINATOR_KEY_PRIORITY.indexOf(a.key);
        const ib = DISCRIMINATOR_KEY_PRIORITY.indexOf(b.key);
        const pa = ia === -1 ? 999 : ia;
        const pb = ib === -1 ? 999 : ib;
        return pa !== pb ? pa - pb : a.key.localeCompare(b.key);
      });
    const sibReqs = ov.properties
      .filter((p) => p.required && p.schema.kind !== 'never' && !universalReqKeys.has(p.name))
      .map((p) => p.name)
      .sort();
    return JSON.stringify({ lits: sibLits, reqs: sibReqs }) === ownSig;
  });

  if (matchingSiblings.length > 0) {
    for (const prop of variant.properties) {
      if (!prop.required || prop.schema.kind === 'never') continue;
      const ownKind = classifyScalarJsonKind(prop.schema);
      if (!ownKind) continue;
      const differsFromSibling = matchingSiblings.some((sib) => {
        const sibProp = sib.properties.find((sp) => sp.name === prop.name);
        if (!sibProp) return false;
        const sibKind = classifyScalarJsonKind(sibProp.schema);
        return sibKind !== undefined && sibKind !== ownKind;
      });
      if (!differsFromSibling) continue;
      const pExpr = `rawJson.path(${toJavaStringLiteral(prop.name)})`;
      if (ownKind === 'string') {
        checks.push(`${pExpr}.isTextual()`);
      } else if (ownKind === 'numOrBool') {
        checks.push(`(${pExpr}.isNumber() || ${pExpr}.isBoolean())`);
      } else if (ownKind === 'array') {
        checks.push(`${pExpr}.isArray()`);
      } else if (ownKind === 'object') {
        checks.push(`${pExpr}.isObject()`);
      }
    }
  }

  return {
    methodSuffixHint,
    predicateExpr: checks.join(' && ')
  };
};

const emitOutputUnionClass = ({
  className,
  variants,
  description,
  isStatic,
  ctx
}: {
  className: string;
  variants: IrSchema[];
  description?: string;
  isStatic: boolean;
  ctx: NestedTypeContext;
}): string => {
  const modifier = isStatic ? 'public static final' : 'public final';
  const variantInfos: Array<{
    schema: IrSchema;
    kindTag: 'object' | 'string' | 'number' | 'boolean' | 'array' | 'map';
    variantClass?: string;
    methodSuffix: string;
    javaType: string;
    predicateExpr?: string;
  }> = [];

  const usedMethodNames = new Set<string>(['rawJson']);

  const reserveMethodSuffix = (preferred: string): string => {
    const clean = toJavaPascalCase(preferred) || 'Variant';
    let candidate = clean;
    let idx = 2;
    while (
      usedMethodNames.has(`as${candidate}`) ||
      usedMethodNames.has(`is${candidate}`) ||
      usedMethodNames.has(lowercaseFirst(candidate))
    ) {
      candidate = `${clean}${idx}`;
      idx += 1;
    }
    usedMethodNames.add(`as${candidate}`);
    usedMethodNames.add(`is${candidate}`);
    usedMethodNames.add(lowercaseFirst(candidate));
    return candidate;
  };

  const objectVariants = variants.filter(
    (v): v is Extract<IrSchema, { kind: 'object' }> => v.kind === 'object'
  );

  for (let i = 0; i < variants.length; i += 1) {
    const variant = variants[i]!;
    if (variant.kind === 'object') {
      const { methodSuffixHint, predicateExpr } = buildObjectVariantMatchExpr({
        variant,
        allObjectVariants: objectVariants
      });
      const suffix = reserveMethodSuffix(methodSuffixHint || `Variant${i + 1}`);
      const preferredCls = isStatic ? `${className}${suffix}` : `${suffix}Variant`;
      const variantCls = reserveNestedClassName(preferredCls, ctx.usedClassNames);
      const clsCode = emitOutputObjectClass({
        className: variantCls,
        properties: variant.properties,
        description: variant.description ?? `${className} ${suffix} variant.`,
        isStatic: true,
        emitScopeClasses: false,
        ctx
      });
      ctx.rootScopeClasses.push(clsCode);
      variantInfos.push({
        schema: variant,
        kindTag: 'object',
        variantClass: variantCls,
        methodSuffix: suffix,
        javaType: variantCls,
        predicateExpr
      });
    } else if (variant.kind === 'primitive' && variant.type === 'string') {
      const suffix = reserveMethodSuffix('Text');
      variantInfos.push({
        schema: variant,
        kindTag: 'string',
        methodSuffix: suffix,
        javaType: 'String'
      });
    } else if (variant.kind === 'enum' || variant.kind === 'literal') {
      const suffix = reserveMethodSuffix(
        variant.kind === 'literal' && typeof variant.value === 'string' ? 'Text' : 'Scalar'
      );
      const javaType =
        variant.kind === 'enum' ? resolveEnumJavaType(variant) : resolveLiteralJavaType(variant);
      variantInfos.push({
        schema: variant,
        kindTag: javaType === 'String' ? 'string' : javaType === 'Boolean' ? 'boolean' : 'number',
        methodSuffix: suffix,
        javaType
      });
    } else if (
      variant.kind === 'primitive' &&
      (variant.type === 'integer' || variant.type === 'number')
    ) {
      const suffix = reserveMethodSuffix('Number');
      variantInfos.push({
        schema: variant,
        kindTag: 'number',
        methodSuffix: suffix,
        javaType: variant.type === 'integer' ? 'Long' : 'Double'
      });
    } else if (variant.kind === 'primitive' && variant.type === 'boolean') {
      const suffix = reserveMethodSuffix('Boolean');
      variantInfos.push({
        schema: variant,
        kindTag: 'boolean',
        methodSuffix: suffix,
        javaType: 'Boolean'
      });
    } else if (variant.kind === 'array') {
      const suffix = reserveMethodSuffix(variant.items.kind === 'object' ? 'Parts' : 'List');
      const itemType = resolveJavaType({
        schema: variant.items,
        hintName: `${className}${suffix}Item`,
        ctx
      });
      variantInfos.push({
        schema: variant,
        kindTag: 'array',
        methodSuffix: suffix,
        javaType: `List<${itemType}>`
      });
    } else if (variant.kind === 'record') {
      const suffix = reserveMethodSuffix('Object');
      const valType = resolveJavaType({
        schema: variant.valueType,
        hintName: `${className}${suffix}Value`,
        ctx
      });
      variantInfos.push({
        schema: variant,
        kindTag: 'map',
        methodSuffix: suffix,
        javaType: `Map<String, ${valType}>`
      });
    }
  }

  const methodBlocks: string[] = [];
  for (const info of variantInfos) {
    if (info.kindTag === 'object' && info.variantClass) {
      const pred = info.predicateExpr ?? 'rawJson != null && rawJson.isObject()';
      methodBlocks.push(
        `  public boolean is${info.methodSuffix}() {\n    return ${pred};\n  }\n\n  public Optional<${info.variantClass}> as${info.methodSuffix}() {\n    if (!is${info.methodSuffix}()) {\n      return Optional.empty();\n    }\n    try {\n      return Optional.ofNullable(JsonCodec.treeToValue(rawJson, ${info.variantClass}.class));\n    } catch (Exception ignored) {\n      return Optional.empty();\n    }\n  }`
      );
    } else if (info.kindTag === 'string') {
      methodBlocks.push(
        `  public boolean is${info.methodSuffix}() {\n    return rawJson != null && rawJson.isTextual();\n  }\n\n  public Optional<String> as${info.methodSuffix}() {\n    return is${info.methodSuffix}() ? Optional.of(rawJson.asText()) : Optional.empty();\n  }\n\n  public String ${lowercaseFirst(info.methodSuffix)}() {\n    return is${info.methodSuffix}() ? rawJson.asText() : null;\n  }`
      );
    } else if (info.kindTag === 'number') {
      const conv = info.javaType === 'Long' ? 'rawJson.asLong()' : 'rawJson.asDouble()';
      methodBlocks.push(
        `  public boolean is${info.methodSuffix}() {\n    return rawJson != null && rawJson.isNumber();\n  }\n\n  public Optional<${info.javaType}> as${info.methodSuffix}() {\n    return is${info.methodSuffix}() ? Optional.of(${conv}) : Optional.empty();\n  }`
      );
    } else if (info.kindTag === 'boolean') {
      methodBlocks.push(
        `  public boolean is${info.methodSuffix}() {\n    return rawJson != null && rawJson.isBoolean();\n  }\n\n  public Optional<Boolean> as${info.methodSuffix}() {\n    return is${info.methodSuffix}() ? Optional.of(rawJson.asBoolean()) : Optional.empty();\n  }`
      );
    } else if (info.kindTag === 'array') {
      methodBlocks.push(
        `  public boolean is${info.methodSuffix}() {\n    return rawJson != null && rawJson.isArray();\n  }\n\n  public Optional<${info.javaType}> as${info.methodSuffix}() {\n    if (!is${info.methodSuffix}()) {\n      return Optional.empty();\n    }\n    try {\n      return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<${info.javaType}>() {}.getType()));\n    } catch (Exception ignored) {\n      return Optional.empty();\n    }\n  }\n\n  public ${info.javaType} ${lowercaseFirst(info.methodSuffix)}() {\n    return as${info.methodSuffix}().orElse(null);\n  }`
      );
    } else if (info.kindTag === 'map') {
      methodBlocks.push(
        `  public boolean is${info.methodSuffix}() {\n    return rawJson != null && rawJson.isObject();\n  }\n\n  public Optional<${info.javaType}> as${info.methodSuffix}() {\n    if (!is${info.methodSuffix}()) {\n      return Optional.empty();\n    }\n    try {\n      return Optional.ofNullable(JsonCodec.treeToValue(rawJson, new TypeReference<${info.javaType}>() {}.getType()));\n    } catch (Exception ignored) {\n      return Optional.empty();\n    }\n  }`
      );
    }
  }

  const doc = formatJavadoc([description]);
  const innerFormatted =
    !isStatic && ctx.rootScopeClasses.length > 0
      ? '\n\n' + ctx.rootScopeClasses.map((d) => indentLines(d, 2)).join('\n\n')
      : '';

  return `${doc}${modifier} class ${className} {
  private final JsonNode rawJson;

  @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
  public ${className}(JsonNode rawJson) {
    this.rawJson = rawJson;
  }

  public static ${className} fromJson(JsonNode rawJson) {
    return new ${className}(rawJson);
  }

  @JsonValue
  public JsonNode rawJson() {
    return rawJson;
  }

${methodBlocks.join('\n\n')}${innerFormatted}
}`;
};

const emitInputUnionInterface = ({
  ifaceName,
  variants,
  description,
  isStatic,
  ctx
}: {
  ifaceName: string;
  variants: IrSchema[];
  description?: string;
  isStatic: boolean;
  ctx: NestedTypeContext;
}): string => {
  const modifier = isStatic ? 'public static sealed' : 'public sealed';
  const variantClasses: string[] = [];
  const factoryMethods: string[] = [];
  const usedFactories = new Set<string>(['ofRaw']);

  for (let i = 0; i < variants.length; i += 1) {
    const variant = variants[i]!;
    if (variant.kind === 'object') {
      let preferredName = `Variant${i + 1}`;
      if (variant.properties.some((p) => p.name === 'id' && p.required)) {
        preferredName = 'ById';
      } else if (variant.properties.some((p) => p.name === 'collectionIds' && p.required)) {
        preferredName = 'ByCollectionIds';
      } else if (variant.properties.some((p) => p.name === 'apiFileIds' && p.required)) {
        preferredName = 'ByApiFiles';
      } else if (variant.properties.some((p) => p.name === 'externalFileId' && p.required)) {
        preferredName = 'ByExternalFile';
      } else {
        const disc = variant.properties.find(
          (p) =>
            p.schema.kind === 'literal' &&
            typeof p.schema.value === 'string' &&
            ['type', 'mode', 'action', 'role'].includes(p.name)
        );
        if (disc && disc.schema.kind === 'literal') {
          preferredName = toJavaPascalCase(String(disc.schema.value));
        } else if (variant.properties.length > 0 && variant.properties[0]!.required) {
          preferredName = `By${toJavaPascalCase(variant.properties[0]!.name)}`;
        }
      }
      const clsPrefix = isStatic ? `${ifaceName}${preferredName}` : preferredName;
      const vCls = reserveNestedClassName(clsPrefix, ctx.usedClassNames);
      const clsCode = emitInputObjectClass({
        className: vCls,
        properties: variant.properties,
        description: variant.description ?? `${ifaceName} ${vCls} variant.`,
        isStatic: true,
        implementsList: [ifaceName],
        isMultipart: false,
        emitScopeClasses: false,
        ctx
      });
      variantClasses.push(clsCode);
      const baseFactory = `${lowercaseFirst(preferredName)}Builder`;
      let factoryName = baseFactory;
      let fIdx = 2;
      while (usedFactories.has(factoryName)) {
        factoryName = `${baseFactory}${fIdx}`;
        fIdx += 1;
      }
      usedFactories.add(factoryName);
      factoryMethods.push(
        `  static ${vCls}.Builder ${factoryName}() {\n    return ${vCls}.builder();\n  }`
      );
    } else if (
      variant.kind === 'array' ||
      variant.kind === 'record' ||
      variant.kind === 'primitive' ||
      variant.kind === 'enum' ||
      variant.kind === 'literal'
    ) {
      const valType = resolveJavaType({
        schema: variant,
        hintName: `${ifaceName}Variant${i + 1}Value`,
        ctx
      });
      const vCls = reserveNestedClassName(
        isStatic ? `${ifaceName}ValueVariant${i + 1}` : `ValueVariant${i + 1}`,
        ctx.usedClassNames
      );
      const wrapperCls = `public static final class ${vCls} implements ${ifaceName} {
  private final ${valType} value;

  public ${vCls}(${valType} value) {
    this.value = Objects.requireNonNull(value, "value must not be null");
  }

  @JsonValue
  public ${valType} value() {
    return value;
  }
}`;
      variantClasses.push(wrapperCls);
      factoryMethods.push(
        `  static ${ifaceName} ofVariant${i + 1}(${valType} value) {\n    return new ${vCls}(value);\n  }`
      );
    }
  }

  const rawCls = reserveNestedClassName(
    isStatic ? `${ifaceName}RawVariant` : 'RawVariant',
    ctx.usedClassNames
  );
  variantClasses.push(`public static final class ${rawCls} implements ${ifaceName} {
  private final Object value;

  public ${rawCls}(Object value) {
    this.value = value;
  }

  @JsonValue
  public Object value() {
    return value;
  }
}`);
  factoryMethods.push(
    `  static ${ifaceName} ofRaw(Object rawValue) {\n    return new ${rawCls}(rawValue);\n  }`
  );

  if (ifaceName === 'DatasetsCollectionsDeleteParams') {
    factoryMethods.push(
      `  static ById byId(String collectionId) {\n    return ById.builder().id(collectionId).build();\n  }`,
      `  static ByCollectionIds byCollectionIds(List<String> collectionIds) {\n    return ByCollectionIds.builder().collectionIds(collectionIds).build();\n  }`,
      `  static ByCollectionIds byCollectionIds(String... collectionIds) {\n    return ByCollectionIds.builder().collectionIds(List.of(collectionIds)).build();\n  }`,
      `  static ByApiFiles byApiFiles(String datasetId, List<String> apiFileIds) {\n    return ByApiFiles.builder().datasetId(datasetId).apiFileIds(apiFileIds).build();\n  }`
    );
  }

  const extraScope =
    !isStatic && ctx.rootScopeClasses.length > 0
      ? '\n\n' + ctx.rootScopeClasses.map((c) => indentLines(c, 2)).join('\n\n')
      : '';

  const doc = formatJavadoc([description]);
  return `${doc}${modifier} interface ${ifaceName} {\n\n${factoryMethods.join('\n\n')}\n\n${variantClasses.map((c) => indentLines(c, 2)).join('\n\n')}${extraScope}\n}`;
};

const resolveJavaType = ({
  schema,
  hintName,
  ctx
}: {
  schema: IrSchema;
  hintName: string;
  ctx: NestedTypeContext;
}): string => {
  switch (schema.kind) {
    case 'primitive':
      return resolvePrimitiveJavaType(schema);
    case 'literal':
      return resolveLiteralJavaType(schema);
    case 'enum':
      return resolveEnumJavaType(schema);
    case 'unknown':
    case 'never':
      return 'Object';
    case 'binary':
      return schema.multiple ? 'List<FileUpload>' : 'FileUpload';
    case 'tuple':
      return 'List<Object>';
    case 'array': {
      const elemHint = `${hintName}Item`;
      const elemType = resolveJavaType({ schema: schema.items, hintName: elemHint, ctx });
      return `List<${elemType}>`;
    }
    case 'record': {
      const valType = resolveJavaType({
        schema: schema.valueType,
        hintName: `${hintName}Value`,
        ctx
      });
      return `Map<String, ${valType}>`;
    }
    case 'object': {
      const activeProps = schema.properties.filter((p) => p.schema.kind !== 'never');
      if (activeProps.length === 0) {
        return 'Map<String, Object>';
      }
      const clsName = reserveNestedClassName(hintName, ctx.usedClassNames);
      const clsCode =
        ctx.direction === 'input'
          ? emitInputObjectClass({
              className: clsName,
              properties: activeProps,
              description: schema.description,
              isStatic: true,
              implementsList: [],
              isMultipart: false,
              emitScopeClasses: false,
              ctx
            })
          : emitOutputObjectClass({
              className: clsName,
              properties: activeProps,
              description: schema.description,
              isStatic: true,
              emitScopeClasses: false,
              ctx
            });
      ctx.rootScopeClasses.push(clsCode);
      return clsName;
    }
    case 'union': {
      if (ctx.direction === 'input') {
        if (isAuthProxyBodyUnion(schema)) {
          return 'AuthProxy';
        }
        if (isAuthProxyQueryUnion(schema)) {
          emitSharedAuthProxyInput(ctx.sharedFiles);
          return 'AuthProxyInput';
        }
        if (isDatasetTagUnion(schema)) {
          emitSharedDatasetTagInput(ctx.sharedFiles);
          return 'DatasetTagInput';
        }
        if (isChatMessagesUnion(schema)) {
          emitSharedChatMessage(ctx.sharedFiles);
          return 'ChatMessage';
        }
      }

      const { nonNullVariants } = splitNullableUnion(schema.variants);
      if (nonNullVariants.length === 0) {
        return 'Object';
      }
      if (nonNullVariants.length === 1) {
        return resolveJavaType({ schema: nonNullVariants[0]!, hintName, ctx });
      }
      if (isAllStringLike(nonNullVariants)) {
        return 'String';
      }
      if (isAllInteger(nonNullVariants)) {
        return 'Long';
      }
      if (isAllNumeric(nonNullVariants)) {
        return 'Double';
      }

      const unionName = reserveNestedClassName(hintName, ctx.usedClassNames);
      if (ctx.direction === 'output') {
        const unionCls = emitOutputUnionClass({
          className: unionName,
          variants: nonNullVariants,
          description: schema.description,
          isStatic: true,
          ctx
        });
        ctx.rootScopeClasses.push(unionCls);
        return unionName;
      }

      const inputUnion = emitInputUnionInterface({
        ifaceName: unionName,
        variants: nonNullVariants,
        description: schema.description,
        isStatic: true,
        ctx
      });
      ctx.rootScopeClasses.push(inputUnion);
      return unionName;
    }
  }
};

type InputFieldMeta = {
  prop: IrProperty;
  javaName: string;
  baseType: string;
  isJsonField: boolean;
  isFileField: boolean;
  isLiteralFixed: boolean;
  literalExpr?: string;
  docNote?: string;
  collectionKind?: 'list' | 'map';
};

const emitInputObjectClass = ({
  className,
  properties,
  description,
  isStatic,
  implementsList,
  isMultipart,
  emitScopeClasses = true,
  ctx
}: {
  className: string;
  properties: IrProperty[];
  description?: string;
  isStatic: boolean;
  implementsList: string[];
  isMultipart: boolean;
  emitScopeClasses?: boolean;
  ctx: NestedTypeContext;
}): string => {
  const activeProps = properties.filter((p) => p.schema.kind !== 'never');
  const usedFields = new Set<string>();
  const fields: InputFieldMeta[] = [];

  for (const prop of activeProps) {
    const javaName = toJavaIdentifier(prop.name, usedFields);
    const isFileField = prop.schema.kind === 'binary';
    const isLiteralFixed =
      prop.required && !isNullableSchema(prop.schema) && prop.schema.kind === 'literal';

    let unwrappedSchema = prop.schema;
    const nullable = isNullableSchema(prop.schema);
    if (prop.schema.kind === 'union') {
      const { nonNullVariants } = splitNullableUnion(prop.schema.variants);
      if (nonNullVariants.length === 1) {
        unwrappedSchema = nonNullVariants[0]!;
      } else if (nonNullVariants.length > 1) {
        unwrappedSchema = { ...prop.schema, variants: nonNullVariants };
      }
    }

    const baseType = resolveJavaType({
      schema: unwrappedSchema,
      hintName: `${className}${capitalize(javaName)}`,
      ctx
    });
    const isJsonField = !isFileField && !isLiteralFixed && (!prop.required || nullable);
    const collectionKind = baseType.startsWith('List<')
      ? 'list'
      : baseType.startsWith('Map<')
        ? 'map'
        : undefined;

    fields.push({
      prop,
      javaName,
      baseType,
      isJsonField,
      isFileField,
      isLiteralFixed,
      literalExpr:
        isLiteralFixed && prop.schema.kind === 'literal'
          ? renderLiteralExpr(prop.schema.value)
          : undefined,
      docNote: formatAllowedNote(unwrappedSchema),
      collectionKind
    });
  }

  const allImplements = [...implementsList];
  let multipartFileExpr = 'null';
  if (isMultipart) {
    allImplements.push('MultipartPayloadSource');
    const fileField = fields.find((f) => f.isFileField);
    if (fileField) {
      multipartFileExpr = fileField.javaName;
    }
  }
  const implClause = allImplements.length > 0 ? ` implements ${allImplements.join(', ')}` : '';
  const modifier = isStatic ? 'public static final' : 'public final';

  const fieldDecls = fields
    .map((f) => {
      const fieldType = f.isJsonField ? `JsonField<${f.baseType}>` : f.baseType;
      const depAnn = f.prop.deprecated ? '  @Deprecated\n' : '';
      const ann = f.isFileField
        ? '@JsonIgnore'
        : `@JsonProperty(${toJavaStringLiteral(f.prop.name)})`;
      return `${depAnn}  ${ann}\n  private final ${fieldType} ${f.javaName};`;
    })
    .join('\n\n');

  const assignLines = fields
    .map((f) => {
      if (f.isLiteralFixed && f.literalExpr) {
        return `    this.${f.javaName} = ${f.literalExpr};`;
      }
      if (f.isJsonField) {
        return `    this.${f.javaName} = builder.${f.javaName};`;
      }
      if (f.prop.required && !f.baseType.startsWith('JsonField')) {
        return `    this.${f.javaName} = Objects.requireNonNull(builder.${f.javaName}, ${toJavaStringLiteral(`${f.prop.name} must not be null`)});`;
      }
      return `    this.${f.javaName} = builder.${f.javaName};`;
    })
    .join('\n');

  const getters = fields
    .map((f) => {
      const fieldType = f.isJsonField ? `JsonField<${f.baseType}>` : f.baseType;
      const ann = f.isFileField
        ? '@JsonIgnore'
        : `@JsonProperty(${toJavaStringLiteral(f.prop.name)})`;
      const doc = formatJavadoc([f.prop.description, f.docNote], {
        indent: '  ',
        deprecated: f.prop.deprecated
      });
      const depAnn = f.prop.deprecated ? '  @Deprecated\n' : '';
      return `${doc}${depAnn}  ${ann}\n  public ${fieldType} ${f.javaName}() {\n    return ${f.javaName};\n  }`;
    })
    .join('\n\n');

  const toBuilderLines = fields
    .filter((f) => !f.isLiteralFixed)
    .map((f) => `    b.${f.javaName} = this.${f.javaName};`)
    .join('\n');

  const builderFields = fields
    .filter((f) => !f.isLiteralFixed)
    .map((f) => {
      const fieldType = f.isJsonField ? `JsonField<${f.baseType}>` : f.baseType;
      const init = f.isJsonField ? ' = JsonField.ofMissing()' : '';
      return `    private ${fieldType} ${f.javaName}${init};`;
    })
    .join('\n');

  const builderSetters = fields
    .filter((f) => !f.isLiteralFixed)
    .map((f) => {
      const methods: string[] = [];
      const doc = formatJavadoc([f.prop.description, f.docNote], {
        indent: '    ',
        deprecated: f.prop.deprecated
      });
      const depAnn = f.prop.deprecated ? '    @Deprecated\n' : '';
      if (f.isJsonField) {
        const copyExpr =
          f.collectionKind === 'list'
            ? `value == null ? JsonField.ofNull() : JsonField.of(List.copyOf(value))`
            : f.collectionKind === 'map'
              ? `value == null ? JsonField.ofNull() : JsonField.of(Collections.unmodifiableMap(new LinkedHashMap<>(value)))`
              : `JsonField.ofNullable(value)`;
        methods.push(
          `${doc}${depAnn}    public Builder ${f.javaName}(${f.baseType} value) {\n      this.${f.javaName} = ${copyExpr};\n      return this;\n    }`
        );
        if (f.baseType === 'Long') {
          methods.push(
            `${depAnn}    public Builder ${f.javaName}(int value) {\n      this.${f.javaName} = JsonField.of(Long.valueOf(value));\n      return this;\n    }`
          );
        }
        methods.push(
          `${depAnn}    public Builder ${f.javaName}Field(JsonField<${f.baseType}> field) {\n      this.${f.javaName} = field == null ? JsonField.ofMissing() : field;\n      return this;\n    }`,
          `${depAnn}    public Builder ${f.javaName}Null() {\n      this.${f.javaName} = JsonField.ofNull();\n      return this;\n    }`,
          `${depAnn}    public Builder omit${capitalize(f.javaName)}() {\n      this.${f.javaName} = JsonField.ofMissing();\n      return this;\n    }`
        );
      } else {
        const copyExpr =
          f.collectionKind === 'list'
            ? `value == null ? null : List.copyOf(value)`
            : f.collectionKind === 'map'
              ? `value == null ? null : Collections.unmodifiableMap(new LinkedHashMap<>(value))`
              : `value`;
        methods.push(
          `${doc}${depAnn}    public Builder ${f.javaName}(${f.baseType} value) {\n      this.${f.javaName} = ${copyExpr};\n      return this;\n    }`
        );
        if (f.baseType === 'Long') {
          methods.push(
            `${depAnn}    public Builder ${f.javaName}(int value) {\n      this.${f.javaName} = Long.valueOf(value);\n      return this;\n    }`
          );
        }
        if (f.isFileField && f.baseType === 'FileUpload') {
          methods.push(
            `${depAnn}    public Builder ${f.javaName}(java.nio.file.Path path) throws java.io.IOException {\n      this.${f.javaName} = FileUpload.ofPath(path);\n      return this;\n    }`
          );
        }
      }
      return methods.join('\n\n');
    })
    .join('\n\n');

  const multipartMethod = isMultipart
    ? `\n  @Override\n  @JsonIgnore\n  public Object multipartFileValue() {\n    return ${multipartFileExpr};\n  }\n`
    : '';

  const innerFormatted =
    emitScopeClasses && ctx.rootScopeClasses.length > 0
      ? '\n\n' + ctx.rootScopeClasses.map((c) => indentLines(c, 2)).join('\n\n')
      : '';

  const doc = formatJavadoc([description]);
  return `${doc}${modifier} class ${className}${implClause} {
${fieldDecls}

  private ${className}(Builder builder) {
${assignLines}
  }

  public static Builder builder() {
    return new Builder();
  }

  public Builder toBuilder() {
    Builder b = new Builder();
${toBuilderLines}
    return b;
  }

${getters}${multipartMethod}

  public static final class Builder {
${builderFields}

    private Builder() {}

${builderSetters}

    public ${className} build() {
      return new ${className}(this);
    }
  }${innerFormatted}
}`;
};

type OutputFieldMeta = {
  prop: IrProperty;
  javaName: string;
  javaType: string;
  docNote?: string;
  legacyScalarName?: string;
};

const emitOutputObjectClass = ({
  className,
  properties,
  description,
  isStatic,
  emitScopeClasses = true,
  ctx
}: {
  className: string;
  properties: IrProperty[];
  description?: string;
  isStatic: boolean;
  emitScopeClasses?: boolean;
  ctx: NestedTypeContext;
}): string => {
  const activeProps = properties.filter((p) => p.schema.kind !== 'never');
  const usedFields = new Set<string>();
  const fields: OutputFieldMeta[] = [];

  for (const prop of activeProps) {
    const javaName = toJavaIdentifier(prop.name, usedFields);
    let unwrappedSchema = prop.schema;
    if (prop.schema.kind === 'union') {
      const { nonNullVariants } = splitNullableUnion(prop.schema.variants);
      if (nonNullVariants.length === 1) {
        unwrappedSchema = nonNullVariants[0]!;
      } else if (nonNullVariants.length > 1) {
        unwrappedSchema = { ...prop.schema, variants: nonNullVariants };
      }
    }

    const legacyArrayNum = splitArrayAndLegacyNumberUnion(unwrappedSchema);
    const resolvedSchema =
      legacyArrayNum !== undefined ? legacyArrayNum.arraySchema : unwrappedSchema;
    const javaType = resolveJavaType({
      schema: resolvedSchema,
      hintName: `${className}${capitalize(javaName)}`,
      ctx
    });

    const legacyScalarName =
      legacyArrayNum !== undefined
        ? toJavaIdentifier(`legacy${capitalize(javaName)}`, usedFields)
        : undefined;

    fields.push({
      prop,
      javaName,
      javaType,
      docNote: formatAllowedNote(resolvedSchema),
      legacyScalarName
    });
  }

  const modifier = isStatic ? 'public static final' : 'public final';
  const fieldDecls = fields
    .map((f) => {
      const depAnn = f.prop.deprecated ? '  @Deprecated\n' : '';
      if (f.legacyScalarName !== undefined) {
        return `${depAnn}  private ${f.javaType} ${f.javaName};\n\n  private Double ${f.legacyScalarName};`;
      }
      return `${depAnn}  @JsonProperty(${toJavaStringLiteral(f.prop.name)})\n  private ${f.javaType} ${f.javaName};`;
    })
    .join('\n\n');

  const getters = fields
    .map((f) => {
      const doc = formatJavadoc([f.prop.description, f.docNote], {
        indent: '  ',
        deprecated: f.prop.deprecated
      });
      const depAnn = f.prop.deprecated ? '  @Deprecated\n' : '';
      if (f.legacyScalarName === undefined) {
        return `${doc}${depAnn}  @JsonProperty(${toJavaStringLiteral(f.prop.name)})\n  public ${f.javaType} ${f.javaName}() {\n    return ${f.javaName};\n  }`;
      }
      const baseGetter = `${doc}${depAnn}  @JsonIgnore\n  public ${f.javaType} ${f.javaName}() {\n    return ${f.javaName};\n  }`;
      const wireGetterName = `serialize${capitalize(f.javaName)}`;
      const setterName = `deserialize${capitalize(f.javaName)}`;
      const legacyDoc = formatJavadoc(
        [
          `Returns the historical scalar numeric value for ${f.prop.name} when present instead of structured items.`
        ],
        { indent: '  ' }
      );
      return `${baseGetter}

  @JsonGetter(${toJavaStringLiteral(f.prop.name)})
  Object ${wireGetterName}() {
    return this.${f.legacyScalarName} != null ? this.${f.legacyScalarName} : this.${f.javaName};
  }

  @JsonSetter(${toJavaStringLiteral(f.prop.name)})
  void ${setterName}(JsonNode value) {
    if (value == null || value.isNull()) {
      this.${f.javaName} = null;
      this.${f.legacyScalarName} = null;
    } else if (value.isArray()) {
      try {
        this.${f.javaName} = JsonCodec.treeToValue(value, new TypeReference<${f.javaType}>() {}.getType());
      } catch (Exception ignored) {
        this.${f.javaName} = null;
      }
      this.${f.legacyScalarName} = null;
    } else if (value.isNumber()) {
      this.${f.javaName} = Collections.emptyList();
      this.${f.legacyScalarName} = Double.valueOf(value.asDouble());
    }
  }

${legacyDoc}  @JsonIgnore
  public Optional<Double> ${f.legacyScalarName}() {
    return Optional.ofNullable(${f.legacyScalarName});
  }`;
    })
    .join('\n\n');

  const innerFormatted =
    emitScopeClasses && ctx.rootScopeClasses.length > 0
      ? '\n\n' + ctx.rootScopeClasses.map((c) => indentLines(c, 2)).join('\n\n')
      : '';

  const doc = formatJavadoc([description]);
  return `${doc}@JsonIgnoreProperties(ignoreUnknown = true)
${modifier} class ${className} {
${fieldDecls}

  private final Map<String, Object> additionalProperties = new LinkedHashMap<>();

  private ${className}() {}

${getters}

  @JsonAnySetter
  void putAdditionalProperty(String key, Object value) {
    if (key != null) {
      this.additionalProperties.put(key, value);
    }
  }

  @JsonAnyGetter
  public Map<String, Object> additionalProperties() {
    return Collections.unmodifiableMap(additionalProperties);
  }${innerFormatted}
}`;
};

const wrapModelFile = (body: string): string => {
  const jsonGetterImport = body.includes('@JsonGetter')
    ? 'import com.fasterxml.jackson.annotation.JsonGetter;\n'
    : '';
  const jsonSetterImport = body.includes('@JsonSetter')
    ? 'import com.fasterxml.jackson.annotation.JsonSetter;\n'
    : '';
  return `package cn.fastgpt.sdk.generated.models;

import cn.fastgpt.sdk.AuthProxy;
import cn.fastgpt.sdk.FileUpload;
import cn.fastgpt.sdk.JsonField;
import cn.fastgpt.sdk.transport.JsonCodec;
import cn.fastgpt.sdk.transport.MultipartPayloadSource;
import com.fasterxml.jackson.annotation.JsonAnyGetter;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonCreator;
${jsonGetterImport}import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
${jsonSetterImport}import com.fasterxml.jackson.annotation.JsonValue;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

${body}
`;
};

const toSpecConstName = (opId: string): string =>
  splitSegments(opId)
    .map((s) => s.toUpperCase())
    .join('_');

const mapResponseModeEnum = (mode: IrResponseMode): string => {
  switch (mode) {
    case 'envelope':
      return 'OperationSpec.ResponseMode.ENVELOPE';
    case 'rawJson':
      return 'OperationSpec.ResponseMode.RAW_JSON';
    case 'void':
      return 'OperationSpec.ResponseMode.VOID';
    case 'binary':
      return 'OperationSpec.ResponseMode.BINARY';
    case 'text':
      throw new Error(`Unsupported Java SDK response mode: ${mode}`);
  }
};

const mapContentTypeEnum = (ct: IrRequestContentType): string => {
  switch (ct) {
    case 'none':
      return 'OperationSpec.RequestContentType.NONE';
    case 'json':
      return 'OperationSpec.RequestContentType.JSON';
    case 'multipart':
      return 'OperationSpec.RequestContentType.MULTIPART';
    case 'octet-stream':
      throw new Error(`Unsupported requestContentType: ${ct}`);
  }
};

const mapMultipartEnum = (mode?: IrMultipartMode): string => {
  if (mode === 'fileAndJsonData') {
    return 'OperationSpec.MultipartMode.FILE_AND_JSON_DATA';
  }
  return 'OperationSpec.MultipartMode.NONE';
};

const mapCarrierEnum = (carrier: IrContextCarrier): string => {
  switch (carrier) {
    case null:
      return 'OperationSpec.ContextCarrier.NONE';
    case 'body':
    case 'multipartData':
      return 'OperationSpec.ContextCarrier.BODY';
    case 'query':
      return 'OperationSpec.ContextCarrier.QUERY';
  }
};

const toResourceClassName = (fullPath: string): string => `${toJavaPascalCase(fullPath)}Resource`;

const collectResourceNodes = (nodes: IrResourceNode[]): IrResourceNode[] => {
  const out: IrResourceNode[] = [];
  for (const node of nodes) {
    out.push(node);
    out.push(...collectResourceNodes(node.children));
  }
  return out;
};

type OpReturnType = {
  javaType: string;
  isParameterized: boolean;
};

const resolveOperationReturnType = (
  op: IrOperation,
  sharedFiles: Map<string, string>
): OpReturnType => {
  if (op.responseMode === 'void') {
    return { javaType: 'Void', isParameterized: false };
  }
  if (op.responseMode === 'binary') {
    return { javaType: 'BinaryStream', isParameterized: false };
  }
  if (!op.responseSchema || !op.responseTypeName) {
    return { javaType: 'JsonNode', isParameterized: false };
  }
  if (op.responseSchema.kind === 'object' || op.responseSchema.kind === 'union') {
    return { javaType: op.responseTypeName, isParameterized: false };
  }
  if (op.responseSchema.kind === 'array') {
    const items = op.responseSchema.items;
    if (items.kind === 'object' || items.kind === 'union') {
      const itemTypeName = `${op.responseTypeName}Item`;
      const itemCtx: NestedTypeContext = {
        direction: 'output',
        rootScopeClasses: [],
        usedClassNames: new Set([itemTypeName]),
        sharedFiles
      };
      const clsBody =
        items.kind === 'object'
          ? emitOutputObjectClass({
              className: itemTypeName,
              properties: items.properties,
              description: `${itemTypeName} item returned by ${op.id}.`,
              isStatic: false,
              ctx: itemCtx
            })
          : emitOutputUnionClass({
              className: itemTypeName,
              variants: splitNullableUnion(items.variants).nonNullVariants,
              description: `${itemTypeName} item returned by ${op.id}.`,
              isStatic: false,
              ctx: itemCtx
            });
      sharedFiles.set(`models/${itemTypeName}.java`, wrapModelFile(clsBody));
      return { javaType: `List<${itemTypeName}>`, isParameterized: true };
    }
  }
  const simpleType = resolveJavaType({
    schema: op.responseSchema,
    hintName: op.responseTypeName,
    ctx: {
      direction: 'output',
      rootScopeClasses: [],
      usedClassNames: new Set([op.responseTypeName]),
      sharedFiles
    }
  });
  return {
    javaType: simpleType,
    isParameterized: simpleType.includes('<')
  };
};

const emitSyncResourceClass = (
  node: IrResourceNode,
  returnTypes: Map<string, OpReturnType>
): string => {
  const clsName = toResourceClassName(node.fullPath);
  const childFields = node.children
    .map((child) => {
      const childCls = toResourceClassName(child.fullPath);
      const fieldName = lowercaseFirst(toJavaPascalCase(child.name));
      return `  private final ${childCls} ${fieldName};`;
    })
    .join('\n');

  const childInit = node.children
    .map((child) => {
      const childCls = toResourceClassName(child.fullPath);
      const fieldName = lowercaseFirst(toJavaPascalCase(child.name));
      return `    this.${fieldName} = new ${childCls}(transport);`;
    })
    .join('\n');

  const childAccessors = node.children
    .map((child) => {
      const childCls = toResourceClassName(child.fullPath);
      const fieldName = lowercaseFirst(toJavaPascalCase(child.name));
      return `  public ${childCls} ${fieldName}() {\n    return ${fieldName};\n  }`;
    })
    .join('\n\n');

  const methods: string[] = [];
  for (const op of node.operations) {
    const specConst = `OperationSpecs.${toSpecConstName(op.id)}`;
    const methodName = toJavaRawCamelCase(op.method);
    const hasParams = op.requestTypeName !== undefined;
    const reqCls = hasParams ? toJavaRequestTypeName(op.requestTypeName!) : undefined;
    const ret = returnTypes.get(op.id)!;
    const isDualMode = op.streamMethod !== undefined && op.requestContentType === 'json';
    const fixedJsonArg = isDualMode ? ', Map.of("stream", Boolean.FALSE)' : '';
    const doc = formatJavadoc([op.summary, op.description], { indent: '  ' });
    const reqParamArg = hasParams ? `${reqCls} params` : '';
    const reqParamArgComma = hasParams ? `${reqCls} params, ` : '';
    const reqPass = hasParams ? 'params' : 'null';

    if (op.responseMode === 'void') {
      methods.push(
        `${doc}  public void ${methodName}(${reqParamArg}) {\n    ${methodName}(${hasParams ? 'params, ' : ''}RequestOptions.none());\n  }\n\n${doc}  public void ${methodName}(${reqParamArgComma}RequestOptions options) {\n    transport.executeVoid(${specConst}, ${reqPass}, options);\n  }`
      );
    } else if (op.responseMode === 'binary') {
      methods.push(
        `${doc}  public BinaryStream ${methodName}(${reqParamArg}) {\n    return ${methodName}(${hasParams ? 'params, ' : ''}RequestOptions.none());\n  }\n\n${doc}  public BinaryStream ${methodName}(${reqParamArgComma}RequestOptions options) {\n    return transport.executeBinary(${specConst}, ${reqPass}, options);\n  }`
      );
    } else {
      const typeArg = ret.isParameterized
        ? `new TypeReference<${ret.javaType}>() {}.getType()`
        : `${ret.javaType}.class`;
      methods.push(
        `${doc}  public ${ret.javaType} ${methodName}(${reqParamArg}) {\n    return ${methodName}(${hasParams ? 'params, ' : ''}RequestOptions.none());\n  }\n\n${doc}  public ${ret.javaType} ${methodName}(${reqParamArgComma}RequestOptions options) {\n    return transport.executeJson(${specConst}, ${reqPass}${fixedJsonArg}, ${typeArg}, options);\n  }`
      );
    }

    if (op.streamMethod) {
      const streamMethod = toJavaRawCamelCase(op.streamMethod);
      const streamFixed = isDualMode ? 'Map.of("stream", Boolean.TRUE)' : 'Map.of()';
      const sDoc = formatJavadoc([`${op.summary} (SSE streaming response).`], { indent: '  ' });
      methods.push(
        `${sDoc}  public ChatStream ${streamMethod}(${reqParamArg}) {\n    return ${streamMethod}(${hasParams ? 'params, ' : ''}RequestOptions.none());\n  }\n\n${sDoc}  public ChatStream ${streamMethod}(${reqParamArgComma}RequestOptions options) {\n    return transport.executeSse(${specConst}, ${reqPass}, ${streamFixed}, options, true);\n  }`
      );
    }
  }

  return `package cn.fastgpt.sdk.generated.resources;

import cn.fastgpt.sdk.BinaryStream;
import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.*;
import cn.fastgpt.sdk.sse.ChatStream;
import cn.fastgpt.sdk.transport.FastGPTTransport;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/** Generated synchronous resource client for {@code ${node.fullPath}}. */
public class ${clsName} {
  protected final FastGPTTransport transport;
${childFields ? childFields + '\n' : ''}
  public ${clsName}(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
${childInit ? childInit + '\n' : ''}  }

${childAccessors ? childAccessors + '\n\n' : ''}${methods.join('\n\n')}
}
`;
};

const emitAsyncResourceClass = (
  node: IrResourceNode,
  returnTypes: Map<string, OpReturnType>
): string => {
  const clsName = `Async${toResourceClassName(node.fullPath)}`;
  const childFields = node.children
    .map((child) => {
      const childCls = `Async${toResourceClassName(child.fullPath)}`;
      const fieldName = lowercaseFirst(toJavaPascalCase(child.name));
      return `  private final ${childCls} ${fieldName};`;
    })
    .join('\n');

  const childInit = node.children
    .map((child) => {
      const childCls = `Async${toResourceClassName(child.fullPath)}`;
      const fieldName = lowercaseFirst(toJavaPascalCase(child.name));
      return `    this.${fieldName} = new ${childCls}(transport);`;
    })
    .join('\n');

  const childAccessors = node.children
    .map((child) => {
      const childCls = `Async${toResourceClassName(child.fullPath)}`;
      const fieldName = lowercaseFirst(toJavaPascalCase(child.name));
      return `  public ${childCls} ${fieldName}() {\n    return ${fieldName};\n  }`;
    })
    .join('\n\n');

  const methods: string[] = [];
  for (const op of node.operations) {
    const specConst = `OperationSpecs.${toSpecConstName(op.id)}`;
    const methodName = toJavaRawCamelCase(op.method);
    const hasParams = op.requestTypeName !== undefined;
    const reqCls = hasParams ? toJavaRequestTypeName(op.requestTypeName!) : undefined;
    const ret = returnTypes.get(op.id)!;
    const isDualMode = op.streamMethod !== undefined && op.requestContentType === 'json';
    const fixedJsonArg = isDualMode ? ', Map.of("stream", Boolean.FALSE)' : '';
    const doc = formatJavadoc([op.summary, op.description], { indent: '  ' });
    const reqParamArg = hasParams ? `${reqCls} params` : '';
    const reqParamArgComma = hasParams ? `${reqCls} params, ` : '';
    const reqPass = hasParams ? 'params' : 'null';

    if (op.responseMode === 'void') {
      methods.push(
        `${doc}  public CompletableFuture<Void> ${methodName}(${reqParamArg}) {\n    return ${methodName}(${hasParams ? 'params, ' : ''}RequestOptions.none());\n  }\n\n${doc}  public CompletableFuture<Void> ${methodName}(${reqParamArgComma}RequestOptions options) {\n    return transport.executeVoidAsync(${specConst}, ${reqPass}, options);\n  }`
      );
    } else if (op.responseMode === 'binary') {
      methods.push(
        `${doc}  public CompletableFuture<BinaryStream> ${methodName}(${reqParamArg}) {\n    return ${methodName}(${hasParams ? 'params, ' : ''}RequestOptions.none());\n  }\n\n${doc}  public CompletableFuture<BinaryStream> ${methodName}(${reqParamArgComma}RequestOptions options) {\n    return transport.executeBinaryAsync(${specConst}, ${reqPass}, options);\n  }`
      );
    } else {
      const typeArg = ret.isParameterized
        ? `new TypeReference<${ret.javaType}>() {}.getType()`
        : `${ret.javaType}.class`;
      methods.push(
        `${doc}  public CompletableFuture<${ret.javaType}> ${methodName}(${reqParamArg}) {\n    return ${methodName}(${hasParams ? 'params, ' : ''}RequestOptions.none());\n  }\n\n${doc}  public CompletableFuture<${ret.javaType}> ${methodName}(${reqParamArgComma}RequestOptions options) {\n    return transport.executeJsonAsync(${specConst}, ${reqPass}${fixedJsonArg}, ${typeArg}, options);\n  }`
      );
    }

    if (op.streamMethod) {
      const streamMethod = toJavaRawCamelCase(op.streamMethod);
      const streamFixed = isDualMode ? 'Map.of("stream", Boolean.TRUE)' : 'Map.of()';
      const sDoc = formatJavadoc([`${op.summary} (SSE streaming response).`], { indent: '  ' });
      methods.push(
        `${sDoc}  public CompletableFuture<ChatStream> ${streamMethod}(${reqParamArg}) {\n    return ${streamMethod}(${hasParams ? 'params, ' : ''}RequestOptions.none());\n  }\n\n${sDoc}  public CompletableFuture<ChatStream> ${streamMethod}(${reqParamArgComma}RequestOptions options) {\n    return transport.executeSseAsync(${specConst}, ${reqPass}, ${streamFixed}, options, true);\n  }`
      );
    }
  }

  return `package cn.fastgpt.sdk.generated.resources;

import cn.fastgpt.sdk.BinaryStream;
import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.*;
import cn.fastgpt.sdk.sse.ChatStream;
import cn.fastgpt.sdk.transport.FastGPTTransport;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;

/** Generated asynchronous resource client for {@code ${node.fullPath}}. */
public class ${clsName} {
  protected final FastGPTTransport transport;
${childFields ? childFields + '\n' : ''}
  public ${clsName}(FastGPTTransport transport) {
    this.transport = Objects.requireNonNull(transport, "transport must not be null");
${childInit ? childInit + '\n' : ''}  }

${childAccessors ? childAccessors + '\n\n' : ''}${methods.join('\n\n')}
}
`;
};

const emitOperationSpecsFile = (ir: SdkIrDocument): string => {
  const entries = ir.operations.map((op) => {
    const constName = toSpecConstName(op.id);
    const pathParams = op.pathParams.map(toJavaStringLiteral).join(', ');
    const queryParams = op.queryParams.map(toJavaStringLiteral).join(', ');
    const supportsIdentity = op.identityCarrier !== null;
    const requiresAppId = op.appIdCarrier !== null;
    const retryable = op.retryable !== false;
    return `  public static final OperationSpec ${constName} =
      new OperationSpec(
          ${toJavaStringLiteral(op.id)},
          ${toJavaStringLiteral(op.httpMethod)},
          ${toJavaStringLiteral(op.path)},
          ${mapResponseModeEnum(op.responseMode)},
          ${mapContentTypeEnum(op.requestContentType)},
          ${mapMultipartEnum(op.multipartMode)},
          ${pathParams ? `List.of(${pathParams})` : 'List.of()'},
          ${queryParams ? `List.of(${queryParams})` : 'List.of()'},
          ${mapCarrierEnum(op.appIdCarrier)},
          ${mapCarrierEnum(op.identityCarrier)},
          ${supportsIdentity},
          ${requiresAppId},
          ${retryable},
          "file");`;
  });

  return `package cn.fastgpt.sdk.generated.resources;

import cn.fastgpt.sdk.transport.OperationSpec;
import java.util.List;

/** Generated operation metadata table derived from the FastGPT OpenAPI IR. */
public final class OperationSpecs {
  private OperationSpecs() {}

${entries.join('\n\n')}
}
`;
};

/**
 * Generates Java 17 model, OperationSpecs, and sync/async resource source files
 * keyed by relative path under {@code sdk/java/src/main/java/cn/fastgpt/sdk/generated/}.
 */
export const emitJavaFiles = (ir: SdkIrDocument): Record<string, string> => {
  const files = new Map<string, string>();
  const returnTypes = new Map<string, OpReturnType>();

  for (const op of ir.operations) {
    if (op.requestTypeName !== undefined && op.requestSchema !== undefined) {
      const topName = toJavaRequestTypeName(op.requestTypeName);
      const docLine = `${topName} represents request parameters for {@code ${op.id}} (${op.httpMethod} ${op.path}).`;
      const ctx: NestedTypeContext = {
        direction: 'input',
        rootScopeClasses: [],
        usedClassNames: new Set([topName]),
        sharedFiles: files
      };

      const body =
        op.requestSchema.kind === 'object'
          ? emitInputObjectClass({
              className: topName,
              properties: op.requestSchema.properties,
              description: docLine,
              isStatic: false,
              implementsList: [],
              isMultipart: op.requestContentType === 'multipart',
              ctx
            })
          : emitInputUnionInterface({
              ifaceName: topName,
              variants: op.requestSchema.variants,
              description: docLine,
              isStatic: false,
              ctx
            });
      files.set(`models/${topName}.java`, wrapModelFile(body));
    }

    if (op.responseTypeName !== undefined && op.responseSchema !== undefined) {
      const topName = op.responseTypeName;
      if (op.responseSchema.kind === 'object') {
        const docLine = `${topName} represents the response payload for {@code ${op.id}} (${op.httpMethod} ${op.path}).`;
        const body = emitOutputObjectClass({
          className: topName,
          properties: op.responseSchema.properties,
          description: docLine,
          isStatic: false,
          ctx: {
            direction: 'output',
            rootScopeClasses: [],
            usedClassNames: new Set([topName]),
            sharedFiles: files
          }
        });
        files.set(`models/${topName}.java`, wrapModelFile(body));
      } else if (op.responseSchema.kind === 'union') {
        const docLine = `${topName} represents the response payload for {@code ${op.id}} (${op.httpMethod} ${op.path}).`;
        const body = emitOutputUnionClass({
          className: topName,
          variants: splitNullableUnion(op.responseSchema.variants).nonNullVariants,
          description: docLine,
          isStatic: false,
          ctx: {
            direction: 'output',
            rootScopeClasses: [],
            usedClassNames: new Set([topName]),
            sharedFiles: files
          }
        });
        files.set(`models/${topName}.java`, wrapModelFile(body));
      }
    }

    returnTypes.set(op.id, resolveOperationReturnType(op, files));
  }

  files.set('resources/OperationSpecs.java', emitOperationSpecsFile(ir));

  for (const node of collectResourceNodes(ir.resources)) {
    const clsName = toResourceClassName(node.fullPath);
    files.set(`resources/${clsName}.java`, emitSyncResourceClass(node, returnTypes));
    files.set(`resources/Async${clsName}.java`, emitAsyncResourceClass(node, returnTypes));
  }

  return Object.fromEntries([...files.entries()].sort(([a], [b]) => a.localeCompare(b)));
};
