/** S3: A write condition is enforced by the service, or refused by the client. It is never ignored. */
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { createS3Client } from "../../../src/backend/s3/client.ts";
import { probeConditionalWrites } from "../../../src/backend/s3/probe.ts";
import type { S3ClientOptionsType } from "../../../src/backend/s3/types.ts";
import { credentials } from "./fixture.ts";

/** An S3-shaped service that enforces or ignores each condition. It records every request. */
function service(rules: { create: boolean; replace: boolean; refusal?: number; denied?: boolean }) {
  const objects = new Map<string, { body: Uint8Array; etag: string }>();
  const requests: string[] = [];
  let version = 0;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const key = new URL(request.url).pathname;
    requests.push(request.method);
    const current = objects.get(key);
    const fail = (status: number) => new Response("<Error><Code>Refused</Code></Error>", { status });
    if (request.method === "PUT") {
      if (rules.denied) return fail(403);
      const [match, noneMatch] = [request.headers.get("if-match"), request.headers.get("if-none-match")];
      if (rules.create && noneMatch === "*" && current) return fail(rules.refusal ?? 412);
      if (rules.replace && match !== null && match !== current?.etag) return fail(rules.refusal ?? 412);
      const etag = `"v${++version}"`;
      objects.set(key, { body: new Uint8Array(await request.arrayBuffer()), etag });
      return new Response(null, { status: 200, headers: { etag } });
    }
    if (request.method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return fail(404);
  };
  const client = (options: Partial<S3ClientOptionsType> = {}) =>
    createS3Client({
      endpoint: "https://storage.example",
      bucket: "bucket",
      region: "auto",
      credentials,
      fetch,
      ...options,
    });
  return { objects, requests, client };
}

describe("S3 write conditions", () => {
  it("refuses every condition before a request when the service does not enforce them", async () => {
    const { client, requests } = service({ create: false, replace: false });
    const weak = client({ conditionalWrite: false });
    let read = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        read = true;
        controller.close();
      },
    }, { highWaterMark: 0 });
    const revision = { kind: "etag", value: '"a"' } as const;
    for (
      const action of [
        () => weak.put("a", Uint8Array.of(1), { ifMatch: '"a"' }),
        () => weak.put("a", body, { ifNoneMatch: "*" }),
        () => weak.put("a", Uint8Array.of(1), { revision }),
        () => weak.copy("a", "b", { ifNoneMatch: "*" }),
        () => weak.delete("a", { revision }),
        () => weak.completeUpload({ key: "a", id: "1" }, [{ number: 1, etag: '"a"' }], { ifMatch: '"a"' }),
      ]
    ) await expect(action()).rejects.toThrow("conditionalWrite: false");
    expect(requests).toEqual([]);
    expect(read).toBe(false);
    await weak.put("a", Uint8Array.of(1));
    expect(requests).toEqual(["PUT"]);
  });

  it("finds out which conditions the service enforces, and leaves nothing behind", async () => {
    for (const create of [true, false]) {
      for (const replace of [true, false]) {
        const { client, objects } = service({ create, replace });
        expect(await probeConditionalWrites(client(), { prefix: "tmp/" })).toEqual({ create, replace });
        expect(objects.size).toBe(0);
      }
    }
    const { client } = service({ create: true, replace: true, refusal: 501 });
    expect(await probeConditionalWrites(client())).toEqual({ create: false, replace: false });
  });

  it("does not take another failure for an answer", async () => {
    const { client, objects, requests } = service({ create: true, replace: true, denied: true });
    await expect(probeConditionalWrites(client())).rejects.toMatchObject({ status: 403 });
    expect(objects.size).toBe(0);
    expect(requests.at(-1)).toBe("DELETE");
    await expect(probeConditionalWrites(service({ create: true, replace: true }).client({ conditionalWrite: false })))
      .rejects.toThrow("conditionalWrite: false");
  });
});
