import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { readS3Range, S3RangeError } from "../../../src/backend/s3/rust.ts";

const kernel = { checkS3: () => 2 };

const head = () => new Response(null, { headers: { "content-length": "3", etag: '"revision"' } });
const reply = (body: BodyInit) =>
  new Response(body, { status: 206, headers: { "content-range": "bytes 1-2/3", etag: '"revision"' } });

describe("Rust S3 range host", () => {
  it("dispatches the conditional range and publishes only exact bytes", async () => {
    const result = await readS3Range(
      {
        async request(request) {
          if (request.method === "HEAD") return head();
          expect(request.headers).toEqual({ range: "bytes=1-2", "if-match": '"revision"' });
          return reply(Uint8Array.of(15, 29));
        },
      },
      kernel,
      "object",
      1,
      2,
    );
    expect(result).toEqual({ bytes: Uint8Array.of(15, 29), etag: '"revision"' });
  });

  it("rejects a body that ends early or exceeds the admitted length", async () => {
    for (const [data, code] of [[Uint8Array.of(1), -30], [Uint8Array.of(1, 2, 3), -29]] as const) {
      await expect(readS3Range(
        {
          request: (request) => Promise.resolve(request.method === "HEAD" ? head() : reply(data)),
        },
        kernel,
        "object",
        1,
        2,
      )).rejects.toMatchObject({ code });
    }
  });

  it("cancels a stalled body on abort and preserves the caller's reason", async () => {
    const controller = new AbortController();
    const reason = new Error("cancel range");
    let cancelled: unknown;
    let reading!: () => void;
    const started = new Promise<void>((resolve) => reading = resolve);
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        reading();
        return new Promise<void>(() => {});
      },
      cancel(received) {
        cancelled = received;
      },
    }, { highWaterMark: 0 });
    const result = readS3Range(
      {
        request: (request) => Promise.resolve(request.method === "HEAD" ? head() : reply(stream)),
      },
      kernel,
      "object",
      1,
      2,
      controller.signal,
    );
    const rejected = expect(result).rejects.toBe(reason);
    await started;
    controller.abort(reason);
    await rejected;
    expect(cancelled).toBe(reason);
    expect(stream.locked).toBe(false);
  });

  it("retires a response rejected by the Rust adapter", async () => {
    let retired = false;
    const response = new Response(
      new ReadableStream({
        cancel() {
          retired = true;
        },
      }),
      { status: 412 },
    );
    await expect(readS3Range(
      {
        request: (request) => Promise.resolve(request.method === "HEAD" ? head() : response),
      },
      { checkS3: (frame) => frame[1] === 0 ? 2 : -26 },
      "object",
      1,
      2,
    )).rejects.toMatchObject(
      {
        code: -26,
        status: 412,
      } satisfies Partial<S3RangeError>,
    );
    expect(retired).toBe(true);
  });
});
