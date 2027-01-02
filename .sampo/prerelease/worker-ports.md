---
npm/@okikio/opfs: minor
---

Host a fixed OPFS mount in a dedicated worker, service worker, or iframe. A new `MessageChannel` supplies each client
with a private port and its own close and idle timeout. Existing SharedWorker callers can continue using
`connectOpfsWorker()` and can now choose classic startup or inject a ponyfill per connection.

See [browser environments](./docs/environments.md#sessions-over-messageport) for a complete iframe handoff and the
lifecycle limits for service workers.
