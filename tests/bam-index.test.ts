import { it } from "node:test";
import { deepEqual, equal } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { openIndexedBam } from "../src/dataset/bam-index.ts";
import { createByteSource } from "../src/source.ts";

interface Query {
  reference: string;
  start: number;
  end: number;
  expectedSam: string;
}
interface Profile {
  bam: { base64: string };
  bai?: { base64: string };
  csi: { base64: string };
  queries: Query[];
}

it("reads native BAI and CSI selections, including duplicate and crossing records", async () => {
  const corpus = JSON.parse(readFileSync(new URL("./fixtures/bai/native/corpus.json", import.meta.url), "utf8")) as {
    cases: Profile[];
  };
  for (const profile of corpus.cases) {
    for (const index of [profile.bai, profile.csi]) {
      if (!index) continue;
      const dataset = await openIndexedBam(
        createByteSource(Buffer.from(profile.bam.base64, "base64")),
        createByteSource(Buffer.from(index.base64, "base64")),
        { pairing: "caller-asserted", maxOutputBytes: 128 * 1048576 },
      );
      equal(dataset.completeness, "index-dependent");
      for (const query of profile.queries) {
        const referenceId = dataset.header.references.findIndex((entry) => entry.name === query.reference);
        const rows = [];
        for await (const read of dataset.query({ referenceId, start: query.start, end: query.end })) {
          const quality = read.qualities ? Buffer.from(read.qualities.map((value) => value + 33)).toString() : "*";
          rows.push([
            read.name,
            read.flags,
            dataset.header.references[read.referenceId]!.name,
            read.position + 1,
            read.mappingQuality,
            read.cigar.map(({ length, operation }) => length + operation).join("") || "*",
            "*",
            0,
            read.templateLength,
            read.sequence ?? "*",
            quality,
          ].join("\t"));
        }
        deepEqual(rows, query.expectedSam.trimEnd().split("\n").filter((line) => !line.startsWith("@")));
      }
    }
  }
});
