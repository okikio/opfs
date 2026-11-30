/** The opened HDF5 file: its root links and dataset selection. @module */
import type { ByteSource } from "../../source.ts";
import type { Hdf5CallOptionsType, Hdf5Dataset, Hdf5File, Hdf5LinkType, Hdf5WorkType } from "./types.ts";
import { openDataset } from "./dataset.ts";
import type { Store } from "./store.ts";
import { authority, fresh } from "./work.ts";
import type { AuthorityType } from "./work.ts";

/** What `openHdf5` hands to the file after it has read the root group. */
export interface RootStateType {
  readonly store: Store;
  /** The open call's owners and signal. Every later call charges them as its parents. */
  readonly opening: AuthorityType;
  readonly links: readonly Hdf5LinkType[];
  readonly source: { readonly identity: string | undefined; readonly stability: ByteSource["stability"] };
}

/** The value `openHdf5` returns. Methods live on the prototype and state is in private fields. */
export class Root implements Hdf5File {
  readonly profile = "classic-contiguous" as const;
  readonly scope = "root-links" as const;
  readonly integrity = "not-provided" as const;
  readonly #state: RootStateType;

  constructor(state: RootStateType) {
    this.#state = state;
  }

  /** A snapshot of the file's lifetime work: the open call and every later call. */
  get work(): Hdf5WorkType {
    return Object.freeze({ ...this.#state.store.lifetime });
  }

  list(call: Hdf5CallOptionsType = {}): readonly Hdf5LinkType[] {
    const { store, opening, links } = this.#state;
    const a = authority({ ...call }, opening);
    a.signal?.throwIfAborted();
    const bytes = links.reduce(
      (n, link) =>
        n + link.nameBytes.length + (link.target === undefined ? 0 : new TextEncoder().encode(link.target).length),
      0,
    );
    store.reserve(a, fresh(), "outputBytes", bytes);
    a.signal?.throwIfAborted();
    return Object.freeze(links.map((link) => Object.freeze({ ...link, nameBytes: new Uint8Array(link.nameBytes) })));
  }

  dataset(name: string, call: Hdf5CallOptionsType = {}): Promise<Hdf5Dataset> {
    const { store, opening, links, source } = this.#state;
    return openDataset(store, opening, links, source, name, call);
  }
}
