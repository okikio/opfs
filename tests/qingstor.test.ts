import { it } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { openQingStorSource } from "../src/qingstor.ts";

const url = "https://bucket.pek3a.qsstor.com/file?version_id=kept";

it("signs a conditional QingStor range and refuses a response from another version", async () => {
  let version: string | undefined = "kept";
  let calls = 0;
  const source = await openQingStorSource(url, {
    sign({ method, url: target, headers }) {
      equal(target, url);
      equal(headers.get("range"), method === "HEAD" ? null : "bytes=1-1");
      equal(headers.get("if-match"), method === "HEAD" ? null : '"revision"');
      return { authorization: "QS fixture:sample", "x-qs-date": "Sun, 16 Aug 2015 09:05:00 GMT" };
    },
    fetch(_input, init) {
      calls++;
      equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      equal(headers.get("x-qs-date"), "Sun, 16 Aug 2015 09:05:00 GMT");
      const object = { etag: '"revision"' };
      return Promise.resolve(
        init?.method === "HEAD"
          ? new Response(null, { headers: { ...object, "content-length": "3" } })
          : new Response(Uint8Array.of(2), {
            status: 206,
            headers: {
              ...object,
              ...(version === undefined ? {} : { "x-qs-version-id": version }),
              "content-range": "bytes 1-1/3",
              "content-length": "1",
            },
          }),
      );
    },
  });
  deepEqual(await source.read(1, 1), Uint8Array.of(2));
  version = "changed";
  await rejects(source.read(1, 1), /object version/u);
  version = undefined;
  await rejects(source.read(1, 1), /object version/u);
  equal(calls, 4);
});
