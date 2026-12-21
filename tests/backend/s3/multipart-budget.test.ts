/** A known-size upload reserves its part slots before acquiring bytes. @module */
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { createS3Client } from "#src/backend/s3/client.ts";
import { planS3Multipart } from "#src/backend/s3/plan.ts";
import { within } from "#tests/harness/gate.ts";
import { completedParts, credentials, xml } from "./fixture.ts";

const partSize = 5 * 1024 * 1024;
const length = partSize + 7;

function source(sizes: number[], pulled: () => void = () => {}) {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled();
      const width = sizes[at++];
      if (width === undefined) return controller.close();
      controller.enqueue(new Uint8Array(width).fill(at));
    },
  }, { highWaterMark: 0 });
}

describe("S3 known-size multipart admission", () => {
  it("uses one body slot without looking ahead and commits in order", async () => {
    const posted = Promise.withResolvers<void>();
    const allow = Promise.withResolvers<void>();
    let pulls = 0;
    const input = source([partSize, 7], () => pulls++);
    const sent: number[] = [];
    const client = createS3Client({
      endpoint: "https://storage.example",
      bucket: "bucket",
      region: "auto",
      credentials,
      partSize,
      concurrency: 4,
      multipart: { maxInFlightBytes: partSize },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const query = new URL(request.url).searchParams;
        if (query.has("uploads")) {
          return xml("<InitiateMultipartUploadResult><UploadId>one</UploadId></InitiateMultipartUploadResult>");
        }
        const number = Number(query.get("partNumber"));
        if (number) {
          sent.push(number);
          if (number === 1) {
            posted.resolve();
            await allow.promise;
          }
          const body = new Uint8Array(await request.arrayBuffer());
          expect(body.length).toBe(number === 1 ? partSize : 7);
          expect(body.every((byte) => byte === number)).toBe(true);
          return new Response(null, { headers: { etag: `"part-${number}"` } });
        }
        expect(request.headers.get("x-amz-mp-object-size")).toBe(String(length));
        expect(completedParts(await request.text())).toEqual([
          { PartNumber: "1", ETag: '"part-1"' },
          { PartNumber: "2", ETag: '"part-2"' },
        ]);
        return xml("<CompleteMultipartUploadResult><ETag>done</ETag></CompleteMultipartUploadResult>");
      },
    });
    const pending = client.put("object", input, { size: length });
    void pending.catch(() => {});
    try {
      await within(posted.promise, "first budgeted part");
      expect(pulls).toBe(1);
      expect(sent).toEqual([1]);
    } finally {
      allow.resolve();
      const result = await pending;
      expect(result.size).toBe(length);
    }
    expect(sent).toEqual([1, 2]);
    expect(input.locked).toBe(false);
  });

  for (const failure of ["short", "long", "ambiguous"] as const) {
    it(`settles ${failure} uploads with the existing publication disposition`, async () => {
      const sent: string[] = [];
      const input = source([partSize, failure === "short" ? 3 : failure === "long" ? 8 : 7]);
      const client = createS3Client({
        endpoint: "https://storage.example",
        bucket: "bucket",
        region: "auto",
        credentials,
        partSize,
        multipart: { maxInFlightBytes: partSize },
        request: { retries: 0 },
        fetch: (input, init) => {
          const request = new Request(input, init);
          const query = new URL(request.url).searchParams;
          if (query.has("uploads")) {
            sent.push("begin");
            return Promise.resolve(
              xml("<InitiateMultipartUploadResult><UploadId>one</UploadId></InitiateMultipartUploadResult>"),
            );
          }
          if (query.has("partNumber")) {
            sent.push(`part ${query.get("partNumber")}`);
            return Promise.resolve(new Response(null, { headers: { etag: '"part"' } }));
          }
          if (request.method === "DELETE") {
            sent.push("abort");
            return Promise.resolve(new Response(null, { status: 204 }));
          }
          sent.push("complete");
          return Promise.reject(new Error("lost completion receipt"));
        },
      });
      if (failure === "ambiguous") {
        await expect(client.put("object", input, { size: length })).rejects.toMatchObject({ effect: "unknown" });
        expect(sent).toEqual(["begin", "part 1", "part 2", "complete"]);
      } else {
        await expect(client.put("object", input, { size: length })).rejects.toThrow("declared size");
        expect(sent).toEqual(["begin", "part 1", "abort"]);
      }
      expect(input.locked).toBe(false);
    });
  }

  it("refuses an unfunded part before acquiring a source and admits a short sole part", async () => {
    const input = source([8]);
    const client = createS3Client({
      endpoint: "https://storage.example",
      bucket: "bucket",
      region: "auto",
      credentials,
      partSize,
      multipart: { maxInFlightBytes: 7 },
      fetch: () => Promise.reject(new Error("no remote work was authorized")),
    });
    const admit = client.admit?.bind(client);
    if (!admit) throw new Error("Expected the S3 preflight operation.");
    expect(admit({ operation: "write", source: "stream" }).supported).toBe(false);
    expect(admit({ operation: "write", source: "stream", size: 8 }).supported).toBe(false);
    expect(admit({ operation: "write", source: "stream", size: 7 })).toMatchObject({
      supported: true,
      partBytes: 7,
      parts: 1,
    });
    expect(admit({ operation: "write", source: "stream", size: 0 }).support).toBe("native");
    await expect(client.put("unknown", input)).rejects.toThrow("requires options.size");
    await expect(client.put("short-budget", input, { size: 8 })).rejects.toThrow("one complete part");
    expect(input.locked).toBe(false);
    expect(planS3Multipart(7, partSize, 4, { maxInFlightBytes: 7 }))
      .toEqual({ partBytes: 7, parts: 1, concurrency: 1 });
  });
});
