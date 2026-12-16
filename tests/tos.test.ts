import { it } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { openTosSource } from "../src/tos.ts";

const url = "https://bucket.tos-cn-beijing.volces.com/object?versionId=kept";

it("signs the exact native version selector and conditional range", async () => {
  const signed: string[] = [];
  const source = await openTosSource(url, {
    sign(request) {
      equal(request.url, url);
      signed.push([request.method, request.headers.get("range"), request.headers.get("if-match")].join(" "));
      request.headers.set("range", "bytes=0-999");
      return { authorization: "TOS4-HMAC-SHA256 fixture" };
    },
    fetch(input, init) {
      equal(String(input), url);
      equal(init?.redirect, "error");
      equal(init?.credentials, "omit");
      const headers = new Headers(init?.headers);
      equal(headers.get("authorization"), "TOS4-HMAC-SHA256 fixture");
      equal(headers.get("range"), init?.method === "HEAD" ? null : "bytes=1-1");
      const common = { etag: '"same"', "x-tos-version-id": "kept" };
      return Promise.resolve(
        init?.method === "HEAD"
          ? new Response(null, { headers: { ...common, "content-length": "3" } })
          : new Response(Uint8Array.of(19), {
            status: 206,
            headers: { ...common, "content-range": "bytes 1-1/3", "content-length": "1" },
          }),
      );
    },
  });
  deepEqual(await source.read(1, 1), Uint8Array.of(19));
  deepEqual(signed, ["HEAD  ", 'GET bytes=1-1 "same"']);
});

it("refuses version drift and signer changes to range semantics", async () => {
  await rejects(
    openTosSource(url, {
      sign: () => ({ range: "bytes=0-1" }),
      fetch: () => {
        throw new Error("Unexpected network request.");
      },
    }),
    /authentication headers/u,
  );
  await rejects(
    openTosSource(url, {
      sign: () => ({ authorization: "fixture" }),
      fetch: () =>
        Promise.resolve(
          new Response(null, {
            headers: { "x-tos-version-id": "other", "content-length": "3", etag: '"same"' },
          }),
        ),
    }),
    /object version/u,
  );
});
