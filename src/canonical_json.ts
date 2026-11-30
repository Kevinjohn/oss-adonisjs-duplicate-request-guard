const MAX_SERIALIZATION_DEPTH = 32

/** Serializes plain JSON with sorted object keys, stopping once the UTF-8 byte budget is exhausted. */
export function serializeCanonicalJson(
  value: unknown,
  maxBytes: number,
  refuse: () => never,
  initialDepth = 0
): string {
  const parts: string[] = []
  const ancestors = new Set<object>()
  let remainingBytes = maxBytes

  const append = (part: string) => {
    remainingBytes -= Buffer.byteLength(part)
    if (remainingBytes < 0) refuse()
    parts.push(part)
  }
  const appendString = (part: string) => {
    // JSON escaping can increase the size. Reject strings that cannot fit before allocating it.
    if (part.length + 2 > remainingBytes) refuse()
    append(JSON.stringify(part))
  }
  const appendValue = (current: unknown, depth: number) => {
    if (depth > MAX_SERIALIZATION_DEPTH) return refuse()
    switch (typeof current) {
      case 'string':
        return appendString(current)
      case 'boolean':
        return append(JSON.stringify(current))
      case 'number':
        return Number.isFinite(current) ? append(JSON.stringify(current)) : refuse()
      case 'object':
        break
      default:
        return refuse()
    }
    if (current === null) return append('null')
    if (ancestors.has(current)) return refuse()
    ancestors.add(current)

    const prototype = Object.getPrototypeOf(current)
    if (Object.getOwnPropertySymbols(current).length > 0) return refuse()
    const appendOwnValue = (key: string | number) => {
      // Reject accessors and hidden values without evaluating them.
      const descriptor = Object.getOwnPropertyDescriptor(current, key)
      if (!descriptor?.enumerable || !('value' in descriptor)) return refuse()
      appendValue(descriptor.value, depth + 1)
    }
    if (Array.isArray(current)) {
      const length = Object.getOwnPropertyDescriptor(current, 'length')!.value as number
      if (
        prototype !== Array.prototype ||
        length > remainingBytes ||
        Object.getOwnPropertyNames(current).length !== length + 1
      ) {
        return refuse()
      }
      append('[')
      for (let index = 0; index < length; index++) {
        if (index > 0) append(',')
        appendOwnValue(index)
      }
      append(']')
    } else {
      if (prototype !== Object.prototype && prototype !== null) return refuse()
      const names = Object.getOwnPropertyNames(current)
      if (names.length > remainingBytes) return refuse()
      append('{')
      for (const [index, key] of names.sort().entries()) {
        if (index > 0) append(',')
        appendString(key)
        append(':')
        appendOwnValue(key)
      }
      append('}')
    }
    ancestors.delete(current)
  }

  appendValue(value, initialDepth)
  return parts.join('')
}

/** Parses the same canonical JSON text used for hashing and freezes every container. */
export function parseFrozenJson<Value>(serialized: string): Value {
  return JSON.parse(serialized, (_key, value: unknown) => {
    return typeof value === 'object' && value !== null ? Object.freeze(value) : value
  }) as Value
}
