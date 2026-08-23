## Summary

<!-- Describe the lease, storage, or maintenance change. -->

## Compatibility and safety

<!--
Call out changes to lifecycle rules, concurrency, idempotency, error codes,
persisted state, PostgreSQL schema, or exported types. Write "none" if the
public contract is unchanged.
-->

## Verification

- [ ] `npm run check`
- [ ] Tests cover concurrency, expiration, idempotency, and invalid state as applicable
- [ ] Storage or result-shape changes include `npm run benchmark` results
- [ ] PostgreSQL changes were tested against a disposable database
- [ ] User-visible or compatibility changes are documented
