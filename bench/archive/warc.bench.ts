/** Measure WARC gzip indexing with many records or gzip signatures inside a stored record. @module */
import { gzipSync } from "node:zlib";
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openWarc } from "#src/archive/warc/mod.ts";
import { createByteSource } from "#src/source.ts";

const encoder = new TextEncoder();

/** Encode with zlib at level zero so embedded gzip signatures survive in stored blocks. */
function member(id: number, body: Uint8Array): Uint8Array {
  const header = encoder.encode(
    `WARC/1.1\r\nWARC-Record-ID: <urn:bench:${id}>\r\nWARC-Type: resource\r\n` +
      `WARC-Date: 2026-12-21T00:00:00Z\r\nContent-Length: ${body.length}\r\n\r\n`,
  );
  const bytes = new Uint8Array(header.length + body.length + 4);
  bytes.set(header);
  bytes.set(body, header.length);
  bytes.fill(13, bytes.length - 4);
  bytes[bytes.length - 3] = 10;
  bytes[bytes.length - 1] = 10;
  return gzipSync(bytes, { level: 0 });
}

bench("WARC gzip index $fixture", function* (state: BenchState<{ fixture: "short records" | "embedded magic" }>) {
  const dense = state.get("fixture") === "short records";
  const body = new Uint8Array(dense ? 80 : 65536).fill(65);
  if (!dense) {
    for (let at = 256; at < body.length; at += 2048) body.set([31, 139, 8], at);
  }
  const members = Array.from({ length: dense ? 256 : 2 }, (_, at) => member(at, body));
  const bytes = new Uint8Array(members.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of members) {
    bytes.set(part, offset);
    offset += part.length;
  }
  const source = createByteSource(bytes);
  yield async () => do_not_optimize(await openWarc(source));
}).args("fixture", ["short records", "embedded magic"]);

await report();
