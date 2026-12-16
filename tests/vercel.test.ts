import { it } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { createVercelClient, VERCEL_PROFILE, VercelCompletionError, VercelPublicationError } from "../src/vercel.ts";
import type { VercelOptionsType } from "../src/vercel.ts";


const api = "https://api.example/api/blob";
const url = "https://content.example/path/item";
const metadata = { pathname: "path/item", url, downloadUrl: url };
const options: Omit<VercelOptionsType, "fetch"> = {
  profile: VERCEL_PROFILE,
  api,
  store: "store",
  token: "fixture",
  authorizeContentURL: (value: string) => value === url,
};

it("keeps account authorization on API operations and reads owned public bytes", async () => {
  const operations: string[] = [];
  const client = createVercelClient({
    ...options,
    fetch: async (input, init) => {
      const target = new URL(String(input));
      operations.push(init!.method!);
      const headers = new Headers(init!.headers);
      equal(init!.redirect, "error");
      equal(headers.get("authorization"), target.origin === new URL(api).origin ? "Bearer fixture" : null);
      if (init!.method === "PUT") {
        equal(target.searchParams.get("pathname"), "path/item");
        deepEqual(init!.body, new Uint8Array([2, 4]));
        return Response.json(metadata);
      }
      if (init!.method === "POST") {
        deepEqual(JSON.parse(new TextDecoder().decode(init!.body as Uint8Array<ArrayBuffer>)), { urls: [url] });
        return Response.json({});
      }
      if (target.href === url) return new Response(new Uint8Array([2, 4]));
      if (target.searchParams.has("url")) return Response.json({ ...metadata, size: 2 });
      return Response.json({ blobs: [{ ...metadata, size: 2 }], hasMore: false });
    },
  });
  const result = await client.put("path/item", new Uint8Array([2, 4]), { contentType: "application/octet-stream" });
  equal(result.blob.size, undefined);
  const read = await client.get(result.blob.url);
  if (read.state !== "present") throw new Error("Expected public bytes.");
  deepEqual(read.bytes, new Uint8Array([2, 4]));
  equal((await client.head(url)).state, "present");
  equal((await client.list()).blobs.length, 1);
  equal((await client.delete("path/item", url)).pathname, "path/item");
  await rejects(client.get("https://unknown.example/file"));
  deepEqual(operations, ["PUT", "GET", "GET", "GET", "POST"]);
});

it("retains a successful status after a malformed receipt and reports an unknown lost reply", async () => {
  const settings = { contentType: "application/octet-stream" };
  const body = new Uint8Array([1]);
  const malformed = createVercelClient({ ...options, fetch: () => Promise.resolve(new Response("{")) });
  await rejects(malformed.put("path/item", body, settings), VercelCompletionError);
  const lost = createVercelClient({ ...options, fetch: () => Promise.reject(new Error("lost reply")) });
  await rejects(lost.put("path/item", body, settings), VercelPublicationError);
});
