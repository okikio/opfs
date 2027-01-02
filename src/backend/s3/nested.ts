/** Mount one selected leaf of an S3 archive stack as a replaceable file. @module */
import { createArchiveAdapter } from "../../adapter/archive.ts";
import { defineAdapter } from "../../adapter/definition.ts";
import { type NestedLayerType, nestedLimits, type NestedLimitsType, openNested } from "../../archive/nested.ts";
import { defineDriver, type DriverPlanInputType, type DriverPlanType } from "../../driver/definition.ts";
import { FileSystemError } from "../../error.ts";
import { createFileSystem } from "../../filesystem/mod.ts";
import type { FileSystem } from "../../filesystem/types.ts";
import { validateName } from "../../path.ts";
import { openObjectSource } from "../../source.ts";
import type { S3Client } from "./types.ts";

export type { CryptomatorVault, NestedLayerType, NestedLimitsType } from "../../archive/nested.ts";
export type { FileSystem } from "../../filesystem/types.ts";
export type { S3Client } from "./types.ts";

/** Select a virtual file name and bound each open and replacement. */
export interface S3NestedOptionsType extends NestedLimitsType {
  /** Single file exposed at the mount root. Defaults to `file`. */
  readonly name?: string;
  /** Cancels initial acquisition. Each later filesystem operation has its own signal. */
  readonly signal?: AbortSignal;
}

/**
 * Open one file through an explicit sequence of 7z COPY, gzip, and resolved Cryptomator content layers. The mount borrows the S3 client.
 * Replacing the file rebuilds the parents and conditionally publishes the complete object using its current mount
 * ETag. An unconfirmed publication or a revision conflict requires reopening before another write.
 */
export async function openS3Nested(
  client: S3Client,
  key: string,
  layers: readonly NestedLayerType[],
  options: S3NestedOptionsType = {},
): Promise<FileSystem> {
  const name = validateName(options.name ?? "file");
  const path = `/${name}`;
  const limits = nestedLimits(options);
  const chain = layers.map((layer): NestedLayerType => {
    if (layer.format === "7z" && typeof layer.member === "string" && layer.member.length) {
      return { format: "7z", member: layer.member };
    }
    if (layer.format === "gzip") return { format: "gzip" };
    if (layer.format === "cryptomator") {
      const { vault, random } = layer;
      return { format: "cryptomator", vault, random };
    }
    throw new TypeError("Nested layers require 7z, gzip, or an opened Cryptomator vault.");
  });
  if (chain.length === 0) throw new TypeError("Select at least one nested layer.");
  const signalOptions = options.signal ? { signal: options.signal } : {};
  const stat = await client.head(key, signalOptions);
  if (!stat?.etag || !etag(stat.etag)) throw new TypeError("A nested S3 mount requires a strong ETag.");
  const source = await openObjectSource(
    {
      capabilities: client.capabilities,
      // Both directions use the same HEAD result, even if the key changes before the GET.
      head: async () => stat,
      get: client.get.bind(client),
    },
    key,
    { ...signalOptions, maxReadBytes: limits.maxBytes },
  );
  if (source.size > Math.min(limits.maxBytes, limits.maxWorkBytes)) {
    throw new FileSystemError("too-large", "open", path, "The S3 object exceeds the nested byte budget.");
  }
  let revision = stat.etag;
  let root: Uint8Array = await source.read(0, source.size, signalOptions);
  let leaf = (await openNested(root, chain, limits, options.signal)).bytes;
  let writable = true;
  let pending = false;

  const project = () =>
    createArchiveAdapter(
      "s3-nested",
      [{ id: 0, name, size: leaf.length, kind: "file" }],
      async (_, { offset, length }) => leaf.slice(offset, offset + length),
      limits.maxBytes,
    );
  let view = project();

  function plan(input: DriverPlanInputType): DriverPlanType {
    const base = view.driver.plan(input);
    if (input.operation !== "write") return base;
    const supported = input.path === path && (input.mode === undefined || input.mode === "replace") && writable;
    return {
      ...base,
      supported,
      support: supported ? "native" : "unsupported",
      problems: supported ? [] : [{
        code: "nested-replacement",
        layer: "driver",
        severity: "error",
        message: "The mount accepts replacement of its selected file. Reopen after a failed publication.",
      }],
    };
  }
  const driver = defineDriver({
    name: "s3-nested",
    kind: "file",
    ownership: "borrowed",
    provides: ["stat", "read", "list", "write"],
    plan,
  });
  return createFileSystem(
    defineAdapter({
      ...view,
      driver,
      admit: plan,
      plan,
      capabilities: { ...view.capabilities, write: true },
      stat: (path, settings) => view.stat(path, settings),
      readFile: (path, settings) => view.readFile(path, settings),
      readDir: (path, settings) => view.readDir(path, settings),
      async writeFile(selected, data, settings) {
        if (
          selected !== path || settings.mode !== "replace" || settings.at !== undefined ||
          settings.mediaType !== undefined || settings.ifRevision !== undefined ||
          !writable || pending
        ) {
          throw new FileSystemError(
            "not-supported",
            "write",
            selected,
            "The mount requires an exclusive full replacement.",
          );
        }
        pending = true;
        try {
          settings.signal?.throwIfAborted();
          if (data.length > limits.maxBytes) {
            throw new FileSystemError("too-large", "write", selected, "Nested replacement exceeds the byte budget.");
          }
          const replacement = new Uint8Array(data);
          const opened = await openNested(root, chain, limits, settings.signal);
          const rebuilt = await opened.replace(replacement, settings.signal);
          settings.signal?.throwIfAborted();

          // Keep the old mounted bytes until we receive this PUT's acknowledgement.
          writable = false;
          const receipt = await client.put(key, rebuilt, {
            ifMatch: revision,
            ...(stat.mediaType === undefined ? {} : { mediaType: stat.mediaType }),
            ...(stat.metadata === undefined ? {} : { metadata: stat.metadata }),
            ...(settings.signal ? { signal: settings.signal } : {}),
          });
          root = rebuilt;
          leaf = replacement;
          view = project();
          if (receipt.etag && etag(receipt.etag)) {
            revision = receipt.etag;
            writable = true;
          }
        } finally {
          pending = false;
        }
      },
    }),
    { maxBufferedWriteBytes: limits.maxBytes },
  );
}

/** An ETag used as an If-Match operand must identify one strong entity. */
function etag(value: string): boolean {
  return /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);
}
