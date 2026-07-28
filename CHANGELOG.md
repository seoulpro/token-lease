# Changelog

Notable changes to this project are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Atomic token reservations with idempotent request handling.
- Exact settlement using actual usage, including bounded overage commits.
- Process-local and PostgreSQL storage adapters.
- Explicit expiration and compare-and-set bucket limits.
