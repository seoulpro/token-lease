# Contributing

Bug reports, focused fixes, and narrowly scoped improvements are welcome.
Please open an issue before starting a large API or storage-format change so
the compatibility requirements can be discussed first.

## Development

Use Node.js 22 or newer:

```sh
npm ci
npm run check
npm run benchmark
```

`npm run check` validates JavaScript syntax and public types, runs the test
suite with coverage thresholds, checks the package metadata, and installs the
packed tarball into a temporary consumer project.

The scaling benchmark records end-to-end reserve/commit cost as retained
history grows. Storage-format or result-shape proposals should include before
and after benchmark output.

To exercise the real PostgreSQL adapter, point the integration test at a
disposable database:

```sh
TOKEN_LEASE_DATABASE_URL=postgresql://localhost/token_lease_test \
  npm run test:postgres
```

The test creates and removes its own uniquely named schema. Do not use a
database account that has access beyond the intended test database.

Please add tests for behavior changes, especially around concurrency,
idempotency, expiration boundaries, and persisted-state validation. Keep
commits focused and describe the user-visible reason for each change.

## Compatibility

Changes to exported types, error codes, lease lifecycle rules,
`schema/postgres.sql`, or the persisted state shape are compatibility changes.
Call them out in the pull request and update the changelog.

By contributing, you agree that your contribution may be distributed under
the MIT License included with this project.
