# Security Policy

## Supported versions

Until the first stable release, security fixes are made on the latest
published `0.x` version only.

## Reporting a vulnerability

Please do not open a public issue for a suspected vulnerability. Email
lim@limsumin.com with:

- the affected version or commit;
- a minimal reproduction or description of the failure;
- the likely impact; and
- any suggested mitigation.

Avoid including real credentials, production data, or unnecessary personal
information. You should receive an acknowledgement within seven days. A fix
timeline will depend on severity and the compatibility impact.

## Scope

The library enforces accounting invariants but does not authenticate callers,
authorize bucket access, meter upstream token use, or manage PostgreSQL access.
Applications remain responsible for those controls and for securing their
database connections and backups.
