/** The opened ArFS drive view: file lookup and folder listing over the selected revisions. @module */
import type { FormatWorkType } from "../../format/budget.ts";
import type { ArfsDriveType, ArfsFile, ArfsFolderType, ArfsIssueType, ArfsView } from "./types.ts";
import { invalid } from "../../format/error.ts";
import { uuid } from "./check.ts";

/** What `openArfs` hands to the view after it has linked every entity to its parent. */
export interface ViewStateType {
  readonly drive: ArfsDriveType;
  readonly entities: readonly (ArfsFolderType | ArfsFile)[];
  /** Each entity by its lowercase UUID. */
  readonly byId: ReadonlyMap<string, ArfsFolderType | ArfsFile>;
  readonly issues: readonly ArfsIssueType[];
  readonly work: FormatWorkType;
  /** The open signal. Lookups stop when it aborts. */
  readonly signal: AbortSignal | undefined;
}

/** The value `openArfs` returns. Methods live on the prototype and state is in private fields. */
export class View implements ArfsView {
  readonly profile = "public-0.15" as const;
  readonly scope = "supplied-selected-revisions" as const;
  readonly integrity = "caller-supplied-metadata" as const;
  readonly drive: ArfsDriveType;
  readonly entities: readonly (ArfsFolderType | ArfsFile)[];
  readonly issues: readonly ArfsIssueType[];
  readonly work: FormatWorkType;
  readonly #state: ViewStateType;

  constructor(state: ViewStateType) {
    this.#state = state;
    this.drive = state.drive;
    this.entities = state.entities;
    this.issues = state.issues;
    this.work = state.work;
  }

  file(id: string): ArfsFile {
    this.#state.signal?.throwIfAborted();
    const entity = this.#state.byId.get(uuid(id));
    if (entity?.kind !== "file") throw invalid("File UUID has no selected file revision.");
    return entity;
  }

  list(
    folderId: string,
  ): { readonly scope: "supplied-selected-revisions"; readonly entries: readonly (ArfsFolderType | ArfsFile)[] } {
    this.#state.signal?.throwIfAborted();
    const id = uuid(folderId);
    if (this.#state.byId.get(id)?.kind !== "folder") throw invalid("Folder UUID has no selected folder revision.");
    return Object.freeze({
      scope: "supplied-selected-revisions" as const,
      entries: Object.freeze(this.entities.filter((e) => e.parentId === id)),
    });
  }
}
