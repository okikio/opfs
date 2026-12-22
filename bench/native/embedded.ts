/** Measure one cold loader call per Node process, including module imports. @module */
import { execFileSync } from "node:child_process";
import { arch, cpus, platform } from "node:os";
import { argv, execPath, resourceUsage, version } from "node:process";
import { fileURLToPath } from "node:url";

const variants = ["scalar", "simd"] as const;
const deliveries = ["gzip", "gzip-ascii85"] as const;
const memories = ["private", "shared"] as const;

/** Finish the timed region before using the returned kernel or module. */
async function sample(
  memory: typeof memories[number],
  variant: typeof variants[number],
  delivery: typeof deliveries[number],
) {
  const baselineKiB = resourceUsage().maxRSS;
  const start = performance.now();
  if (memory === "shared") {
    const { compileEmbeddedSharedWasm } = await import("#src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm(variant, delivery);
    const ms = performance.now() - start;
    const peakKiB = resourceUsage().maxRSS;
    return { ms, peakKiB, baselineKiB, result: WebAssembly.Module.exports(module).length };
  }
  const open = delivery === "gzip"
    ? (await import("#src/native/embedded.ts")).createEmbeddedWasmNative
    : (await import("#src/native/embedded-ascii85.ts")).createAscii85EmbeddedWasmNative;
  using native = await open(variant);
  const ms = performance.now() - start;
  const peakKiB = resourceUsage().maxRSS;
  return { ms, peakKiB, baselineKiB, result: native.xzSimd };
}

if (argv[2] === "--sample") {
  const memory = memories.find((value) => value === argv[3]);
  const variant = variants.find((value) => value === argv[4]);
  const delivery = deliveries.find((value) => value === argv[5]);
  if (!memory || !variant || !delivery) throw new TypeError("Invalid embedded Wasm sample.");
  console.log(JSON.stringify(await sample(memory, variant, delivery)));
} else {
  const entry = fileURLToPath(import.meta.url);
  // Keep artifact inspection in the coordinator so it cannot warm the timed child.
  const [privateArtifacts, sharedArtifacts] = await Promise.all([
    import("#src/native/bytes.ts"),
    import("#src/native/shared/bytes.ts"),
  ]);
  const rounds = 15;
  const samples = [];
  // Alternate delivery order to spread host and filesystem cache effects across both paths.
  for (let round = 0; round < rounds; round++) {
    const order = round % 2 ? deliveries.toReversed() : deliveries;
    for (const memory of memories) {
      for (const variant of variants) {
        for (const delivery of order) {
          const output = execFileSync(execPath, [entry, "--sample", memory, variant, delivery], {
            encoding: "utf8",
            timeout: 30_000,
          });
          const observation: Awaited<ReturnType<typeof sample>> = JSON.parse(output);
          const artifact = (memory === "shared" ? sharedArtifacts : privateArtifacts).embedded[variant];
          samples.push({
            memory,
            variant,
            delivery,
            wasmBytes: artifact.size,
            wasmSha256: artifact.digest,
            ...observation,
          });
        }
      }
    }
  }
  console.log(JSON.stringify({ version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model, samples }, null, 2));
}
