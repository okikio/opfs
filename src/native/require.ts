/** Finds the host's modules and installed packages without an import that a browser cannot resolve. @module */

/** The small part of Node.js `process` this module reads. Bun and Deno supply the same function. */
interface ProcessType {
  getBuiltinModule?(name: string): unknown;
}

/** `process.getBuiltinModule()` without a `node:` import, so browsers can import this module. */
export function builtin<Type>(name: string): Type | undefined {
  const host = (globalThis as { process?: ProcessType }).process;
  return host?.getBuiltinModule?.(name) as Type | undefined;
}

/** A `require` function with `resolve`, as `createRequire()` returns it. */
export interface RequireType {
  (id: string): unknown;
  resolve(id: string): string;
}

/**
 * A `require` that resolves from the working folder. This module does not read `import.meta`: the npm build would
 * replace it with a polyfill that needs Node.js types, and a JSR module has an https: URL that `createRequire`
 * refuses. An application runs from the folder that holds its `node_modules`, so the working folder finds the same
 * packages.
 */
export function requireFromHere(): RequireType {
  const module = builtin<{ createRequire(from: string): RequireType }>("module");
  const path = builtin<{ join(...parts: string[]): string }>("path");
  const cwd = builtin<{ cwd(): string }>("process")?.cwd();
  if (!module || !path || !cwd) throw new Error("This host has no require().");
  return module.createRequire(path.join(cwd, "noop.js"));
}
