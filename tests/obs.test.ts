import { it } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { openObsSource } from "../src/obs.ts";

const url = "https://bucket.obs.cn-north-4.myhuaweicloud.com/file?versionId=kept";

it("signs a conditional OBS range and refuses a response from another version", async () => {
  let version = "kept";
  let calls = 0;
  const source = await openObsSource(url, {
    sign({ method, url: target, headers }) {
      equal(target, url);
      equal(headers.get("range"), method === "HEAD" ? null : "bytes=1-1");
      equal(headers.get("if-match"), method === "HEAD" ? null : '"revision"');
      return { authorization: "OBS fixture:signature", "x-obs-security-token": "temporary" };
    },
    fetch(_input, init) {
      calls++;
      equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      equal(headers.get("x-obs-security-token"), "temporary");
      const object = { etag: '"revision"', "x-obs-version-id": version };
      return Promise.resolve(
        init?.method === "HEAD"
          ? new Response(null, { headers: { ...object, "content-length": "3" } })
          : new Response(Uint8Array.of(2), {
            status: 206,
            headers: { ...object, "content-range": "bytes 1-1/3", "content-length": "1" },
          }),
      );
    },
  });
  deepEqual(await source.read(1, 1), Uint8Array.of(2));
  version = "changed";
  await rejects(source.read(1, 1), /object version/u);
  equal(calls, 3);
});

it("refuses a symbolic link before reading its target", async () => {
  await rejects(
    openObsSource(url, {
      sign: () => ({}),
      fetch: () =>
        Promise.resolve(
          new Response(null, {
            headers: {
              etag: '"revision"',
              "content-length": "3",
              "x-obs-version-id": "kept",
              "x-obs-object-type": "Symlink",
            },
          }),
        ),
    }),
    /symbolic links/u,
  );
});
