/**
 * Bounded reads of public registry metadata and archives, and the shape checks applied to what comes back.
 *
 * @module
 */

/** Enforces object-shaped JSON metadata at the registry boundary. */
export function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}
/** Enforces nonempty metadata and manifest identity strings. */
export function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value) throw new TypeError(`${label} must be a string`);
  return value;
}
/** Reads bounded exact HTTPS registry metadata, treating every non-200 response as a failure. */
export async function json(url: string): Promise<Record<string, unknown>> {
  return record(
    JSON.parse(new TextDecoder().decode(await download(url, 2 * 1024 * 1024))),
    "Registry metadata",
  );
}
/** Bounds both registry request duration and retained archive or metadata bytes. */
export async function download(url: string, cap: number): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (response.status !== 200) {
    const error = new Error(`Public registry HTTP ${response.status}: ${url}`);
    try {
      await response.body?.cancel();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Registry response and cleanup failed");
    }
    throw error;
  }
  if (!response.body) throw new Error(`Empty public registry response: ${url}`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > cap) throw new RangeError(`Public registry response exceeds ${cap} bytes: ${url}`);
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
