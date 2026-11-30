/**
 * Checks for readers whose methods live on a class prototype.
 *
 * Each `open*` reader returns an instance of a private class. Two instances must share one copy of each method, the
 * instance must be frozen, and a method taken off the instance must fail with a `TypeError` instead of silently
 * reading another object's state.
 */
import { expect } from "@std/expect";

/**
 * Asserts that `first` and `second` share each method in `methods` through their prototype and are frozen.
 *
 * @param first One opened reader.
 * @param second A second reader of the same kind.
 * @param methods Method names that must come from the prototype.
 */
export function expectShared<T extends object>(first: T, second: T, methods: readonly (keyof T & string)[]): void {
  expect(Object.isFrozen(first)).toBe(true);
  for (const name of methods) {
    expect(typeof first[name]).toBe("function");
    expect(first[name]).toBe(second[name]);
    expect(Object.hasOwn(first, name)).toBe(false);
  }
}

/**
 * Asserts that calling `method` without a receiver fails with a `TypeError`, synchronously or as a rejection.
 *
 * @param method A method taken off an instance, such as `const { read } = archive`.
 * @param args Arguments that would succeed when the method is called on the instance.
 */
export async function expectDetached(method: (...args: never[]) => unknown, ...args: unknown[]): Promise<void> {
  const call = method as (...args: unknown[]) => unknown;
  await expect(Promise.resolve().then(() => call(...args))).rejects.toThrow(TypeError);
}
