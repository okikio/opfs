import { createDb0Adapter, type Db0AdapterOptionsType, type Db0DatabaseType } from "../backend/db0/adapter.ts";
import { createRxDbAdapter, type RxDbCollectionType } from "../backend/rxdb/adapter.ts";
import {
  createUnstorageAdapter,
  type UnstorageAdapterOptionsType,
  type UnstorageStorageType,
} from "../backend/unstorage/adapter.ts";
import {
  createUnstorageBridge,
  type UnstorageBridgeOptionsType,
  type UnstorageBridgeType,
} from "../bridge/unstorage.ts";
import { defineIntegration, type IntegrationType } from "./definition.ts";

/** unstorage can back `FileSystemType` and also has a real reverse unstorage Driver bridge. */
export const UnstorageIntegration: IntegrationType<
  UnstorageStorageType,
  UnstorageBridgeType,
  UnstorageAdapterOptionsType,
  UnstorageBridgeOptionsType
> = defineIntegration({
  name: "unstorage",
  directions: {
    toOpfs: { supported: true },
    fromOpfs: { supported: true },
  },
  toOpfs: createUnstorageAdapter,
  fromOpfs: createUnstorageBridge,
});

/** An RxDB collection can back `FileSystemType`; reverse support requires the complete RxStorage contract. */
export const RxDbIntegration: IntegrationType<
  RxDbCollectionType,
  never,
  void,
  never
> = defineIntegration({
  name: "rxdb",
  directions: {
    toOpfs: { supported: true },
    fromOpfs: {
      supported: false,
      reason:
        "A reverse bridge must implement the complete RxStorage conflict, query, checkpoint, change-stream, cleanup, and lifecycle contracts.",
    },
  },
  toOpfs: createRxDbAdapter,
});

/** db0 can back `FileSystemType`; `FileSystemType` does not provide SQL database semantics. */
export const Db0Integration: IntegrationType<
  Db0DatabaseType,
  never,
  Db0AdapterOptionsType,
  never
> = defineIntegration({
  name: "db0",
  directions: {
    toOpfs: { supported: true },
    fromOpfs: {
      supported: false,
      reason: "A filesystem does not provide db0 SQL query and dialect semantics.",
    },
  },
  toOpfs: createDb0Adapter,
});
