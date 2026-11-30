/** The opened GeoTIFF: window plans, raw window reads and physical block sources. @module */
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { createView } from "../../format/field.ts";
import type {
  Geotiff,
  GeotiffCallOptionsType,
  GeotiffImageType,
  GeotiffPlanType,
  GeotiffReadType,
  GeotiffWindowType,
  GeotiffWorkType,
} from "./types.ts";
import { authority, collect, extent, fresh, numberAt, product, reserve, valuesOf } from "./work.ts";
import type { AuthorityType, ImageType, SourceStateType, SpanType } from "./work.ts";

/** What `openGeotiff` hands to the raster after it has read every image directory. */
export interface RasterStateType {
  readonly source: SourceStateType;
  readonly identity: string | undefined;
  readonly stability: ByteSource["stability"];
  /** True for II (little-endian) files. */
  readonly little: boolean;
  /** The open call's budget owners and signal. Every later call charges them as its parents. */
  readonly opening: AuthorityType;
  readonly images: readonly ImageType[];
  readonly work: GeotiffWorkType;
  /** Window limits from the open options. */
  readonly policy: { readonly pixels: number; readonly output: number; readonly spans: number };
}

/** The value `openGeotiff` returns. Methods live on the prototype and state is in private fields. */
export class Raster implements Geotiff {
  readonly images: readonly GeotiffImageType[];
  readonly cog = "not-evaluated" as const;
  readonly work: GeotiffWorkType;
  readonly #state: RasterStateType;

  constructor(state: RasterStateType) {
    this.#state = state;
    this.images = Object.freeze(state.images.map((i) => i.public));
    this.work = state.work;
  }

  plan(id: number, window: GeotiffWindowType): GeotiffPlanType {
    const signal = this.#state.opening.signal;
    signal?.throwIfAborted();
    const result = this.#spans(this.#image(id), window).plan;
    signal?.throwIfAborted();
    return result;
  }

  async read(id: number, window: GeotiffWindowType, call: GeotiffCallOptionsType = {}): Promise<GeotiffReadType> {
    const { source, little, opening } = this.#state;
    const auth = authority({ ...call }, opening);
    auth.signal?.throwIfAborted();
    const img = this.#image(id), selected = this.#spans(img, window), work = fresh(), cost = selected.plan;
    reserve(auth, work, cost.sourceBytes, cost.requests, cost.outputBytes);
    const result = valuesOf(img.public.sample, cost.outputBytes / img.bytes);
    for (const span of selected.spans) {
      const bytes = await collect(source, span.offset, span.length, auth), v = createView(bytes);
      for (let i = 0; i < span.length / img.bytes; i++) {
        result[span.output + i] = numberAt(v, i * img.bytes, img.public.sample, little);
      }
      auth.signal?.throwIfAborted();
    }
    work.spans = cost.spans;
    work.chunks = cost.chunks;
    return Object.freeze({
      values: result,
      width: selected.window.width,
      height: selected.window.height,
      samplesPerPixel: img.public.samplesPerPixel,
      integrity: "not-provided",
      work: Object.freeze(work),
    });
  }

  source(id: number, block: number, call: GeotiffCallOptionsType = {}): ByteSource {
    const { source, identity, stability, opening, policy } = this.#state;
    const auth = authority({ ...call }, opening);
    auth.signal?.throwIfAborted();
    const img = this.#image(id);
    assertInteger(block, "GeoTIFF block ID");
    if (block >= img.public.blocks) {
      throw new RangeError("Unknown GeoTIFF block.");
    }
    const offset = img.offsets[block]!, length = img.lengths[block]!;
    const provenance = identity === undefined
      ? undefined
      : JSON.stringify(["geotiff", identity, "physical-block", offset, length]);
    if (provenance !== undefined && provenance.length > 8192) {
      throw new TypeError("GeoTIFF composed block identity exceeds 8192 UTF-16 code units.");
    }
    return Object.freeze({
      size: length,
      ...(provenance !== undefined ? { identity: provenance } : {}),
      ...(stability !== undefined ? { stability } : {}),
      async read(at: number, n: number, next: GeotiffCallOptionsType = {}): Promise<Uint8Array> {
        const child = authority({ ...next }, auth), work = fresh();
        child.signal?.throwIfAborted();
        assertInteger(at, "GeoTIFF block offset");
        assertInteger(n, "GeoTIFF block length");
        if (at > length || n > length - at) {
          throw new RangeError("GeoTIFF block range exceeds stored extent.");
        }
        assertAtMost(n, policy.output, "GeoTIFF raw source interval bytes");
        reserve(child, work, n, Math.ceil(n / 65536), n);
        return await collect(source, offset + at, n, child);
      },
    });
  }

  #image(id: number): ImageType {
    assertInteger(id, "GeoTIFF image ID");
    const result = this.#state.images[id];
    if (!result) throw new RangeError("Unknown GeoTIFF image.");
    return result;
  }

  /** Fixed per-row spans keep plan and read costs identical, even across padded boundary tiles. */
  #spans(
    img: ImageType,
    input: GeotiffWindowType,
  ): { window: GeotiffWindowType; spans: SpanType[]; plan: GeotiffPlanType } {
    const { source, policy } = this.#state;
    const window = { ...input };
    for (const [key, n] of Object.entries(window)) assertInteger(n, `GeoTIFF window ${key}`);
    const { x, y, width, height } = window, d = img.public;
    if (
      ![x, y, width, height].every((n) => Number.isSafeInteger(n) && n >= 0) || x > d.width || y > d.height ||
      width > d.width - x || height > d.height - y
    ) throw new RangeError("GeoTIFF window exceeds image.");
    const pixels = product(width, height), output = product(pixels, d.samplesPerPixel, img.bytes);
    assertAtMost(pixels, policy.pixels, "GeoTIFF selected pixels");
    assertAtMost(output, policy.output, "GeoTIFF window output");
    const spans: SpanType[] = [];
    let sourceBytes = 0, requests = 0;
    const chunks = new Set<number>();
    if (width && height) {
      for (let row = y; row < y + height; row++) {
        for (let col = x; col < x + width;) {
          assertAtMost(spans.length + 1, policy.spans, "GeoTIFF planned row spans");
          const bx = Math.floor(col / d.blockWidth),
            by = Math.floor(row / d.blockHeight),
            block = by * img.across + bx,
            n = Math.min(x + width - col, d.blockWidth - col % d.blockWidth),
            length = product(n, d.samplesPerPixel, img.bytes),
            offset = img.offsets[block]! +
              product((row % d.blockHeight) * d.blockWidth + col % d.blockWidth, d.samplesPerPixel, img.bytes),
            out = product((row - y) * width + col - x, d.samplesPerPixel);
          extent(source, offset, length);
          spans.push({ offset, length, output: out });
          sourceBytes += length;
          requests += Math.ceil(length / 65536);
          chunks.add(block);
          col += n;
        }
      }
    }
    return {
      window,
      spans,
      plan: Object.freeze({
        sourceBytes,
        requests,
        decodedBytes: sourceBytes,
        outputBytes: output,
        pixels,
        spans: spans.length,
        chunks: chunks.size,
      }),
    };
  }
}
