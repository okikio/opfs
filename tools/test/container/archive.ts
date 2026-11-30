/**
 * The uncompressed tar archive that carries the admitted copy into a container.
 * `pack` writes explicit portable headers from the manifest, one bounded file
 * stream at a time.
 *
 * @module
 */
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { finished, pipeline } from "node:stream/promises";
import { digest } from "./tree.ts";
import type { EntryType, ManifestType } from "./verify.ts";
import type { ReadStream, Stats } from "node:fs";
import type { Readable } from "node:stream";

/** The used subset of the archiver API from the locked Testcontainers dependency. */
type ArchiveType = Readable & {
  append(
    source: Uint8Array | Readable,
    header: {
      name: string;
      mode: number;
      uid: number;
      gid: number;
      date: Date;
      type?: string;
      linkname?: string;
      stats?: Stats;
    },
  ): void;
  abort(): void;
  finalize(): Promise<void>;
};

/**
 * Emits explicit portable headers; native Windows junction spellings never enter tar.
 *
 * Archiver is resolved lazily through Testcontainers' locked dependency. Each
 * file stream settles before the next is acquired; supplying Stats keeps tar's
 * stream path bounded instead of its whole-body collection fallback. Deadline
 * and cancellation destroy the current source and both transport sides before
 * temporary-directory removal. Finalization and writer failures remain evidence.
 */
export async function pack(
  tree: string,
  manifest: ManifestType,
  target: string,
  { signal, timeout = 180_000 }: { signal?: AbortSignal; timeout?: number } = {},
) {
  signal?.throwIfAborted();
  const require = createRequire(import.meta.url);
  const parent = createRequire(require.resolve("testcontainers"));
  const entry = parent.resolve("archiver");
  const metadata = JSON.parse(await readFile(parent.resolve("archiver/package.json"), "utf8"));
  const authority = { name: metadata.name, version: metadata.version, entry, entrySha256: await digest(entry) };
  const createArchive = parent("archiver") as (format: "tar", options: { statConcurrency: number }) => ArchiveType;
  const archive = createArchive("tar", { statConcurrency: 1 });
  const writer = createWriteStream(target, { flags: "wx", mode: 0o600 });
  const control = new AbortController();
  const failures: unknown[] = [];
  const retain = (reason: unknown): void => {
    if (!failures.includes(reason)) failures.push(reason);
  };
  let active: ReadStream | undefined;
  let rejectTerminal: (reason?: unknown) => void = () => {};
  const terminal = new Promise<never>((_, reject) => {
    rejectTerminal = reject;
  });
  // Every rejecting task receives a handler before any source is admitted.
  terminal.catch(() => {});
  const stop = (reason: unknown): void => {
    retain(reason);
    if (!control.signal.aborted) {
      control.abort(reason);
      rejectTerminal(reason);
      const error = reason instanceof Error ? reason : new Error("Archive cancelled.", { cause: reason });
      active?.destroy(error);
      archive.abort();
      archive.destroy(error);
      writer.destroy(error);
    }
  };
  const abort = () => stop(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  archive.on("warning", stop);
  archive.on("error", stop);
  writer.on("error", stop);
  const timer = setTimeout(() => stop(new Error("Container archive operational deadline expired.")), timeout);
  const transport = pipeline(archive, writer, { signal: control.signal }).catch((reason) => {
    stop(reason);
    throw reason;
  });
  transport.catch(() => {});
  let finalization: Promise<void> | undefined;
  try {
    if (signal?.aborted) stop(signal.reason);
    for (
      const [name, value] of [
        ["manifest.json", { kind: "file", mode: 0o444 }],
        ...Object.entries(manifest.entries),
      ] as [string, EntryType][]
    ) {
      signal?.throwIfAborted();
      if (control.signal.aborted) throw control.signal.reason;
      let resolveEntry: () => void = () => {};
      const completed = new Promise<void>((accept) => {
        resolveEntry = accept;
      });
      const onEntry = () => resolveEntry();
      archive.once("entry", onEntry);
      let sourceSettlement: Promise<void> | undefined;
      try {
        // Population authority is separate from final admitted protection. Tar may restore a parent
        // when a later root begins, even if another descendant header follows. Owner-write transport
        // directories make that ordering harmless; the unchanged manifest is enforced after extraction.
        if (value.kind !== "directory" && typeof value.mode !== "number") {
          throw new Error(`Archive entry lacks its admitted mode: ${name}`);
        }
        const header = {
          name,
          mode: value.kind === "directory" ? 0o700 : value.mode as number,
          uid: 0,
          gid: 0,
          date: new Date(0),
        };
        if (value.kind === "directory") archive.append(Buffer.alloc(0), { ...header, type: "directory" });
        else if (value.kind === "link") {
          if (value.target === undefined) throw new Error(`Archive alias lacks its admitted target: ${name}`);
          archive.append(Buffer.alloc(0), { ...header, type: "symlink", linkname: value.target });
        } else {
          const path = join(tree, name), stats = await lstat(path);
          active = createReadStream(path, { highWaterMark: 64 * 1024 });
          active.on("error", stop);
          sourceSettlement = finished(active, { cleanup: true });
          sourceSettlement.catch(() => {});
          archive.append(active, { ...header, stats });
        }
        await Promise.race([completed, terminal]);
        if (sourceSettlement) await sourceSettlement;
      } finally {
        archive.removeListener("entry", onEntry);
        if (sourceSettlement) {
          if (control.signal.aborted) {
            active?.destroy(new Error("Archive source cancelled.", { cause: control.signal.reason }));
          }
          const outcome = await Promise.allSettled([sourceSettlement]);
          for (const item of outcome) if (item.status === "rejected") retain(item.reason);
        }
        active = undefined;
      }
    }
    finalization = Promise.race([archive.finalize(), terminal]);
    finalization.catch(() => {});
    await Promise.all([finalization, transport]);
  } catch (reason) {
    stop(reason);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    const outcomes = await Promise.allSettled([transport, ...(finalization ? [finalization] : [])]);
    for (const item of outcomes) if (item.status === "rejected") retain(item.reason);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) {
    throw new AggregateError(failures, "Container archive and owned stream cleanup failed.", { cause: failures[0] });
  }
  return authority;
}
