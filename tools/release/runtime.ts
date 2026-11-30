/**
 * The runtimes a release check uses, resolved to absolute executables, and the bounded child-process runner that
 * captures each command's output as evidence.
 *
 * @module
 */
import { isAbsolute, join } from "node:path";
import { record, string } from "./registry.ts";

export interface ToolType {
  path: string;
  version: string;
}
/** Resolves tool identities while repository runtime configuration still applies.
 * Fresh consumers then use these absolute executables instead of cwd-sensitive shims.
 */
export async function runtimes(evidence: string): Promise<
  { node: ToolType; bun: ToolType; deno: ToolType; npm: ToolType }
> {
  const cwd = Deno.cwd();
  const probe = async (command: string, code: string): Promise<ToolType> => {
    const value = record(
      JSON.parse(
        await run(command, ["--eval", code], cwd, {}, join(evidence, `tool-${command}.log`)),
      ),
      `${command} tool identity`,
    );
    const path = string(value.path, `${command} executable`);
    const version = string(value.version, `${command} version`);
    if (!isAbsolute(path) || !(await Deno.stat(path)).isFile) {
      throw new Error(`${command} must resolve to an absolute executable file`);
    }
    return { path: await Deno.realPath(path), version };
  };
  const node = await probe(
    "node",
    "console.log(JSON.stringify({path:process.execPath,version:process.version}))",
  );
  const bun = await probe(
    "bun",
    "console.log(JSON.stringify({path:process.execPath,version:Bun.version}))",
  );
  const directory = join(evidence, "tool-probe");
  await Deno.mkdir(directory);
  await Deno.writeTextFile(
    join(directory, "package.json"),
    JSON.stringify({ private: true, scripts: { probe: "node probe.cjs" } }),
  );
  await Deno.writeTextFile(
    join(directory, "probe.cjs"),
    "console.log(JSON.stringify({path:process.env.npm_execpath}))\n",
  );
  const selected = record(
    JSON.parse(
      await run(
        "npm",
        ["--prefix", directory, "run", "--silent", "probe"],
        cwd,
        {},
        join(evidence, "tool-npm-path.log"),
      ),
    ),
    "npm tool identity",
  );
  const path = string(selected.path, "npm CLI script");
  if (!isAbsolute(path) || !(await Deno.stat(path)).isFile) {
    throw new Error("npm must resolve to an absolute CLI script file");
  }
  const npm = {
    path: await Deno.realPath(path),
    version: (await run(node.path, [path, "--version"], cwd, {}, join(evidence, "tool-npm-version.log")))
      .trim(),
  };
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(npm.version)) {
    throw new Error("npm CLI version must be an explicit semantic version");
  }
  return { node, bun, deno: { path: Deno.execPath(), version: Deno.version.deno }, npm };
}

/** Runs one bounded child with captured output; cache paths belong only to this consumer. */
export async function run(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  log: string,
): Promise<string> {
  const child = new Deno.Command(command, {
    args,
    cwd,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const readers = [child.stdout.getReader(), child.stderr.getReader()];
  const buffers: Uint8Array[][] = [[], []];
  const lengths = [0, 0];
  let status: Deno.CommandStatus | undefined;
  const completion = Promise.all([
    child.status.then((value) => status = value),
    ...readers.map(async (reader, index) => {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return;
        lengths[index] = (lengths[index] ?? 0) + chunk.value.length;
        if (lengths[index]! > 4 * 1024 * 1024) {
          throw new RangeError("Consumer command output exceeds 4 MiB per pipe");
        }
        buffers[index]!.push(chunk.value);
      }
    }),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Consumer command exceeded 180 seconds")), 180_000);
  });
  const errors: unknown[] = [];
  let output = "";
  try {
    await Promise.race([completion, deadline]);
    if (!status?.success) throw new Error(`Consumer command exited ${status?.code}`);
  } catch (error) {
    errors.push(error);
    if (!status) {
      try {
        child.kill("SIGKILL");
      } catch (cause) {
        errors.push(cause);
      }
      let stopTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        status = await Promise.race([
          child.status,
          new Promise<never>((_, reject) => {
            stopTimer = setTimeout(
              () => reject(new Error("Owned consumer process did not stop after termination")),
              10_000,
            );
          }),
        ]);
      } catch (cause) {
        errors.push(cause);
      } finally {
        if (stopTimer !== undefined) clearTimeout(stopTimer);
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    for (const reader of readers) {
      try {
        await reader.cancel();
      } catch (error) {
        errors.push(error);
      }
      reader.releaseLock();
    }
    const text = buffers.map((parts) => new TextDecoder().decode(Uint8Array.from(parts.flatMap((part) => [...part]))));
    output = text[0] ?? "";
    try {
      await Deno.writeTextFile(
        log,
        `${command} ${args.join(" ")}\nexit=${status?.code ?? "unsettled"}\nstdout:\n${text[0]}\nstderr:\n${text[1]}\n`,
      );
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, `${command} failed; raw output ${log}`);
  return output;
}
/** Retains nested primary/cleanup failures in a human-readable receipt. */
export function describe(value: unknown): string {
  if (value instanceof AggregateError) {
    return `${value.message}\n${[...value.errors].map(describe).join("\n")}`;
  }
  if (value instanceof Error) {
    return `${value.stack ?? value.message}${value.cause ? "\nCaused by: " + describe(value.cause) : ""}`;
  }
  return String(value);
}
