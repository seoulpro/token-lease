# Changelog

Notable changes to this project are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- A worker-isolated scaling benchmark for retained lease history.
- Documentation that distinguishes the record safety ceiling from a
  high-cardinality throughput guarantee.

## [0.1.0] - 2026-07-29

### Added

- Atomic token reservations with idempotent request handling.
- Exact settlement using actual usage, including bounded overage commits.
- Process-local and PostgreSQL storage adapters.
- Explicit expiration and compare-and-set bucket limits.
- A typed package entry point for locating the shipped PostgreSQL schema.

### Fixed

- Hardened lease indexes and persisted-state validation against malformed data.
- Preserved atomic outcomes across storage serialization and connection failures.
- Kept PostgreSQL revisions and operational timestamps consistent under contention.
