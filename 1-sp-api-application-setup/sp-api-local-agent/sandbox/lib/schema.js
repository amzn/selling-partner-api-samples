/**
 * A small Swagger 2.0 schema engine — validate() and synthesize().
 *
 * This is deliberately not a full JSON-Schema implementation. It covers exactly the subset
 * the SP-API models use ($ref, allOf, type, enum, required, properties, items, format,
 * pattern, min/maxLength, min/maxItems) — enough to (a) reject seed data or a request body
 * that violates the contract, and (b) generate a conformant example for /__admin/regenerate.
 * Keeping it in-tree avoids a dependency and keeps the behavior auditable.
 *
 * Both functions take the API's `definitions` map so they can dereference `$ref`s like
 * "#/definitions/Order" against it.
 */

/** Resolve a possibly-$ref schema one hop; merges allOf into a single object schema. */
function resolve(schema, defs) {
  if (!schema) return schema;
  if (schema.$ref) {
    const name = schema.$ref.replace(/^#\/definitions\//, "");
    return resolve(defs[name], defs);
  }
  if (Array.isArray(schema.allOf)) {
    const merged = { type: "object", properties: {}, required: [] };
    for (const part of schema.allOf) {
      const r = resolve(part, defs);
      Object.assign(merged.properties, r.properties || {});
      if (Array.isArray(r.required)) merged.required.push(...r.required);
    }
    return merged;
  }
  return schema;
}

/**
 * Validate a value against a schema. Returns an array of human-readable error strings
 * (empty === valid). `path` is used internally to build dotted error locations.
 */
export function validate(value, schema, defs, path = "$") {
  const s = resolve(schema, defs);
  const errors = [];
  if (!s) return errors;

  // Enum membership is checked before type so a wrong enum reads clearly.
  if (Array.isArray(s.enum) && !s.enum.includes(value)) {
    errors.push(`${path}: "${value}" is not one of [${s.enum.join(", ")}]`);
    return errors;
  }

  const type = s.type;
  if (value === undefined || value === null) {
    // Presence is enforced by the parent's `required`; a null here is only its own problem
    // when the schema forbids it, which the SP-API models express via required, not nullable.
    return errors;
  }

  if (type === "object" || s.properties || s.required) {
    if (typeof value !== "object" || Array.isArray(value)) {
      errors.push(`${path}: expected object, got ${Array.isArray(value) ? "array" : typeof value}`);
      return errors;
    }
    for (const key of s.required || []) {
      if (value[key] === undefined) errors.push(`${path}.${key}: required property missing`);
    }
    for (const [key, propSchema] of Object.entries(s.properties || {})) {
      if (value[key] !== undefined) errors.push(...validate(value[key], propSchema, defs, `${path}.${key}`));
    }
    return errors;
  }

  if (type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array, got ${typeof value}`);
      return errors;
    }
    if (typeof s.minItems === "number" && value.length < s.minItems)
      errors.push(`${path}: fewer than minItems (${s.minItems})`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems)
      errors.push(`${path}: more than maxItems (${s.maxItems})`);
    if (s.items) value.forEach((item, i) => errors.push(...validate(item, s.items, defs, `${path}[${i}]`)));
    return errors;
  }

  if (type === "string") {
    if (typeof value !== "string") {
      errors.push(`${path}: expected string, got ${typeof value}`);
      return errors;
    }
    if (typeof s.minLength === "number" && value.length < s.minLength)
      errors.push(`${path}: shorter than minLength (${s.minLength})`);
    if (typeof s.maxLength === "number" && value.length > s.maxLength)
      errors.push(`${path}: longer than maxLength (${s.maxLength})`);
    if (s.pattern && !new RegExp(s.pattern).test(value))
      errors.push(`${path}: does not match pattern ${s.pattern}`);
    return errors;
  }

  if (type === "integer" || type === "number") {
    if (typeof value !== "number") errors.push(`${path}: expected ${type}, got ${typeof value}`);
    else if (type === "integer" && !Number.isInteger(value)) errors.push(`${path}: expected integer`);
    return errors;
  }

  if (type === "boolean" && typeof value !== "boolean") {
    errors.push(`${path}: expected boolean, got ${typeof value}`);
  }
  return errors;
}

/** True when the value fully satisfies the schema. */
export function isValid(value, schema, defs) {
  return validate(value, schema, defs).length === 0;
}

/**
 * Produce a schema-conformant example value. Prefers an explicit `example`, then the first
 * `enum` member, then a type-appropriate synthesized value. `rng` (a 0..1 function) varies
 * strings/numbers so a batch of synthesized records is not identical; pass a seeded rng for
 * reproducibility. Used only by /__admin/regenerate — the shipped seed is hand-authored.
 */
export function synthesize(schema, defs, rng = () => 0.5, path = "root") {
  const s = resolve(schema, defs);
  if (!s) return null;
  if (s.example !== undefined) return s.example;
  if (Array.isArray(s.enum)) return s.enum[Math.floor(rng() * s.enum.length)] ?? s.enum[0];

  const type = s.type || (s.properties ? "object" : undefined);

  if (type === "object" || s.properties) {
    const out = {};
    // Synthesize required properties always; include the rest so the example is illustrative.
    for (const [key, propSchema] of Object.entries(s.properties || {})) {
      out[key] = synthesize(propSchema, defs, rng, `${path}.${key}`);
    }
    return out;
  }

  if (type === "array") {
    return s.items ? [synthesize(s.items, defs, rng, `${path}[0]`)] : [];
  }

  if (type === "string") {
    if (s.format === "date-time") return "2024-01-15T12:00:00Z";
    if (s.format === "date") return "2024-01-15";
    const token = Math.floor(rng() * 1e6).toString(36);
    let value = `${path.split(".").pop()}-${token}`;
    if (typeof s.minLength === "number" && value.length < s.minLength)
      value = value.padEnd(s.minLength, "0");
    if (typeof s.maxLength === "number" && value.length > s.maxLength)
      value = value.slice(0, s.maxLength);
    return value;
  }

  if (type === "integer") return Math.floor(rng() * 100);
  if (type === "number") return Math.round(rng() * 10000) / 100;
  if (type === "boolean") return rng() > 0.5;
  return null;
}
