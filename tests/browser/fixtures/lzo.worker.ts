/// <reference lib="webworker" />
import { exchangeLzo, type LzoProfileType } from "./lzo.ts";

self.onmessage = async ({ data }: MessageEvent<{ profile: LzoProfileType; input: ArrayBufferLike }>) => {
  try {
    const { plain, packed } = await exchangeLzo(new Uint8Array(data.input), data.profile);
    self.postMessage({ plain, packed }, [plain.buffer, packed.buffer]);
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
