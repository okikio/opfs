---
npm/@okikio/opfs: minor
---

### The bounded JSON parser moved to `@okikio/opfs/_json`

`parseJson`, `readSafeInteger`, `readFiniteNumber` and `JsonLimitsType` moved from `@okikio/opfs/client/_json` to
`@okikio/opfs/_json`. The parser was only for provider clients, but archive, content, crypto and dataset readers need
the same rules, so it now sits beside `@okikio/opfs/_xml`. Change the import path; the names and behavior are the same:

```ts
// Before
import { parseJson } from "@okikio/opfs/client/_json";
// After
import { parseJson } from "@okikio/opfs/_json";

const body = parseJson('{"size":42}', { label: "Example", maxLength: 1024 });
```
