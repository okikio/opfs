/** Compare cold indexing and selected reads against independent 7z fixtures. @module */
import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import { createBlobSource } from "#src/source.ts";
import { openSeven } from "#src/archive/seven/mod.ts";
import { type BenchState, expectBytes, report } from "#bench/harness/result.ts";
import fixtures from "#tests/fixtures/seven/independent.json" with { type: "json" };

// Warm samples share one index and lifetime ledger per profile. This sampling
// allowance does not change the default operation limits used in the cold cases.
const samplingLimits = {
  maxSourceBytes: 64 * 1024 ** 3,
  maxDecodedBytes: 64 * 1024 ** 3,
  maxOutputBytes: 1024 ** 3,
  maxRequests: 10_000_000,
};
const profiles = ["copy", "lzma1", "lzma2", "encoded-lzma1", "solid"] as const;
const archives = await Promise.all(profiles.map(async (profile) => {
  const fixture = fixtures[profile];
  const bytes = decodeBase64(fixture.archive);
  const blob = new Blob([bytes]);
  const source = createBlobSource(blob);
  const archive = await openSeven(source, samplingLimits);
  return { profile, fixture, blob, source, archive };
}));

const indexing = new Map(archives.map(({ profile, source, archive }) => [
  `${profile} archive=${source.size}B source=${archive.work.sourceBytes}B requests=${archive.work.requests}`,
  async () => do_not_optimize(await openSeven(source)),
]));

async function prepareSelection(
  { profile, fixture, blob, source, archive }: typeof archives[number],
  name: string,
  offset: number,
) {
  const entry = archive.entries.find((entry) => entry.name === name)!;
  const expected = decodeBase64(fixture.entries.find((item) => item.name === name)!.body);
  const length = 3;
  const options = { offset, length };
  const uncheckedOptions = { ...options, verify: false };
  const oracle = expected.subarray(offset, offset + length);
  const label = `${profile}/${name} member=${entry.size}B offset=${offset}B output=${length}B`;

  // Verification and work evidence come from untimed calls against the fixture's
  // independent payload. Timings only consume the result of the selected operation.
  expectBytes((await archive.read(entry.id)).bytes, expected, `${label}/full-oracle`);
  const checked = await archive.read(entry.id, options);
  const unchecked = await archive.read(entry.id, uncheckedOptions);
  expectBytes(checked.bytes, oracle, `${label}/verified`);
  expectBytes(unchecked.bytes, oracle, `${label}/unchecked`);
  if (
    checked.integrity !== "crc32-verified" || checked.work.outputBytes !== length ||
    (profile === "copy"
      ? checked.work.sourceBytes !== entry.size || unchecked.work.sourceBytes !== length
      : checked.decoding !== "complete")
  ) throw new Error(`7z preflight work or verification evidence changed for ${label}.`);

  const work = (result: typeof checked) => `source=${result.work.sourceBytes}B decoded=${result.work.decodedBytes}B`;
  const lanes: [string, () => Promise<void>][] = [
    [
      `${label} warm unchecked ${work(unchecked)} termination=${unchecked.decoding}`,
      async () => do_not_optimize(await archive.read(entry.id, uncheckedOptions)),
    ],
    [
      `${label} warm CRC ${work(checked)}`,
      async () => do_not_optimize(await archive.read(entry.id, options)),
    ],
  ];

  if (profile === "copy") {
    const pack = archive.packs[archive.folders[entry.folderId!]!.packId]!;
    // A preindexed Blob slice is a lower bound without index, decoder, or CRC work.
    const slice = () => blob.slice(pack.offset + offset, pack.offset + offset + length).arrayBuffer();
    expectBytes(new Uint8Array(await slice()), oracle, `${label}/native`);
    lanes.push(
      [`${label} preindexed Blob source=${length}B integrity=none`, async () => do_not_optimize(await slice())],
      [
        `${label} cold index+CRC source=${archive.work.sourceBytes + checked.work.sourceBytes}B decoded=${
          archive.work.decodedBytes + checked.work.decodedBytes
        }B`,
        async () => {
          const cold = await openSeven(source);
          do_not_optimize(await cold.read(entry.id, options));
        },
      ],
    );
  }
  return lanes;
}

// Solid appears in cold indexing. The selected-read fixture has one stream per supported member.
const selections = new Map((await Promise.all(archives.flatMap((archive) => {
  if (archive.profile === "solid") return [];
  const cases = [
    prepareSelection(archive, "large.bin", 0),
    prepareSelection(archive, "large.bin", 100000),
  ];
  if (archive.profile === "copy") cases.push(prepareSelection(archive, "folder/first.bin", 0));
  return cases;
}))).flat());

bench("seven cold index / $profile", function* (state: BenchState<{ profile: string }>) {
  yield indexing.get(state.get("profile"))!;
}).args({ profile: [...indexing.keys()] });
bench("seven selection / $lane", function* (state: BenchState<{ lane: string }>) {
  yield selections.get(state.get("lane"))!;
}).args({ lane: [...selections.keys()] });

await report();
