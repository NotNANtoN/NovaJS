/**
 * Runtime invariant assertion with TypeScript narrowing.
 * Fails loudly when an expected boundary invariant is violated.
 */
export function assert(condition: unknown, message: string): asserts condition {
    if (!condition) {
        throw new Error(message);
    }
}

/**
 * Compile-time and runtime exhaustiveness guard for discriminated unions.
 * Fails loudly if an unknown variant reaches runtime.
 */
export function assertNever(value: never, context = 'Unexpected value'): never {
    throw new Error(`${context}: ${JSON.stringify(value)}`);
}
