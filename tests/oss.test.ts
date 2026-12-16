import { it } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { openOssSource } from "../src/oss.ts";

const url = "https://bucket.oss-cn-hangzhou.aliyuncs.com/object?versionId=kept";
const metadata = { etag: '"same"', "content-length": "3", "x-oss-object-type": "Normal" };

it("signs the OSS revision and exact range while accepting the documented HEAD version spelling", async () => {
  const observed: (string | null)[][] = [];
  const source = await openOssSource(url, {
    sign(request) {
      equal(request.url, url);
      observed.push([request.method, request.headers.get("range"), request.headers.get("if-match")]);
      return { authorization: "OSS4-HMAC-SHA256 fixture", "x-oss-content-sha256": "UNSIGNED-PAYLOAD" };
    },
    fetch(input, init) {
      equal(String(input), url);
      equal(init?.redirect, "error");
      equal(new Headers(init?.headers).get("authorization"), "OSS4-HMAC-SHA256 fixture");
      return Promise.resolve(
        init?.method === "HEAD"
          ? new Response(null, { headers: { ...metadata, "x-oss-versionid": "kept" } })
          : new Response(Uint8Array.of(20), {
            status: 206,
            headers: { ...metadata, "x-oss-version-id": "kept", "content-length": "1", "content-range": "bytes 1-1/3" },
          }),
      );
    },
  });
  deepEqual(await source.read(1, 1), Uint8Array.of(20));
  deepEqual(observed, [["HEAD", null, null], ["GET", "bytes=1-1", '"same"']]);
});

it("refuses a symbolic link, conflicting versions, and a full body in place of a range", async () => {
  for (
    const [headers, error] of [
      [{ ...metadata, "x-oss-object-type": "Symlink" }, /regular object/u],
      [{ ...metadata, "x-oss-version-id": "kept", "x-oss-versionid": "other" }, /object version/u],
    ] as const
  ) {
    await rejects(
      openOssSource(url, {
        sign: () => ({}),
        fetch: () => Promise.resolve(new Response(null, { headers })),
      }),
      error,
    );
  }
  const source = await openOssSource(url, {
    sign: () => ({}),
    fetch: (_url, init) =>
      Promise.resolve(
        new Response(init?.method === "HEAD" ? null : Uint8Array.of(1, 2, 3), {
          headers: { ...metadata, "x-oss-version-id": "kept" },
        }),
      ),
  });
  await rejects(source.read(1, 1), /206|range/i);
});
