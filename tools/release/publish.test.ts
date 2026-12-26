import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { published } from "./publish.ts";

const archive = new TextEncoder().encode("archive");
const integrity = "sha512-" + createHash("sha512").update(archive).digest("base64");
const shasum = createHash("sha1").update(archive).digest("hex");

/** Asks a registry that gives `body`, and records the requests. */
function ask(body: unknown, status = 200, token?: string) {
  const requests: Request[] = [];
  const request = ((url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    return Promise.resolve(Response.json(body, { status }));
  }) as typeof fetch;
  return { requests, answer: published("https://registry.example", "1.0.0", archive, token, request) };
}

describe("published()", () => {
  it("is false for an unknown package or version", async () => {
    expect(await ask({}, 404).answer).toBe(false);
    expect(await ask({ versions: { "0.9.0": { dist: { integrity } } } }).answer).toBe(false);
  });

  it("is true for the tested bytes, by either digest", async () => {
    expect(await ask({ versions: { "1.0.0": { dist: { integrity } } } }).answer).toBe(true);
    expect(await ask({ versions: { "1.0.0": { dist: { shasum } } } }).answer).toBe(true);
  });

  it("refuses other bytes, a missing digest and a failed request", async () => {
    for (const dist of [{ integrity: "sha512-other", shasum }, { shasum: "other" }, {}]) {
      await expect(ask({ versions: { "1.0.0": { dist } } }).answer).rejects.toThrow("other bytes");
    }
    await expect(ask({}, 401).answer).rejects.toThrow("HTTP 401");
  });

  it("sends the token only when there is one", async () => {
    const [open, signed] = [ask({}, 404), ask({}, 404, "secret")];
    await Promise.all([open.answer, signed.answer]);
    expect(open.requests[0]!.headers.has("authorization")).toBe(false);
    expect(signed.requests[0]!.headers.get("authorization")).toBe("Bearer secret");
    expect(signed.requests[0]!.url).toBe("https://registry.example/%40okikio%2Fopfs");
  });
});
