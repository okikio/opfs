import { deepEqual, equal, rejects } from "node:assert/strict";
import { it } from "node:test";
import { openUpyunFile } from "../src/upyun.ts";

const url = "https://v0.api.upyun.com/bucket/folder/file";

it("reads native metadata and transfers the owned download stream", async () => {
  const methods: string[] = [];
  const file = openUpyunFile(url, {
    sign(request) {
      methods.push(request.method);
      equal(request.url, url);
      return { authorization: "UPYUN fixture:signature" };
    },
    async fetch(input, init) {
      equal(String(input), url);
      equal(init?.redirect, "error");
      equal(new Headers(init?.headers).get("authorization"), "UPYUN fixture:signature");
      if (init?.method === "GET") return new Response("abc");
      return new Response(null, {
        headers: {
          "x-upyun-file-type": "file",
          "x-upyun-file-size": "3",
          "x-upyun-file-date": "1740000000",
          "content-md5": "fixture",
        },
      });
    },
  });
  deepEqual(await file.head(), { kind: "file", size: 3, created: 1740000000, md5: "fixture" });
  equal(await new Response(await file.download()).text(), "abc");
  deepEqual(methods, ["HEAD", "GET"]);
});

it("retires unexpected responses and refuses a folder download before signing", async () => {
  let retired = false;
  const file = openUpyunFile(url, {
    sign: () => ({}),
    fetch: () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              retired = true;
            },
          }),
          { status: 206 },
        ),
      ),
  });
  await rejects(file.download(), /status 206/u);
  equal(retired, true);
  const folder = openUpyunFile(url + "/", {
    sign() {
      throw new Error("unexpected signer call");
    },
    fetch() {
      throw new Error("unexpected dispatch");
    },
  });
  await rejects(folder.download(), /requires a file path/u);
});
