---
npm/@okikio/opfs: minor
---

Connect multiple same-origin tabs to one fixed OPFS mount through `@okikio/opfs/worker`. Each tab can read, write, and
inspect files, then close its session without stopping other tabs. The worker detects abandoned sessions through a
lease, so cleanup does not depend on a browser disconnect event.
[Setup and limits](../docs/environments.md#sharedworker).
