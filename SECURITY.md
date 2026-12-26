# Security Policy

## Supported versions

Security fixes land on `main`. Tagged releases get the same fixes when a release is cut.

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security problems.

Use [GitHub private vulnerability reporting](https://github.com/saxobroko/cirrus/security/advisories/new) on this repository.

Include:

- A short description of the issue and impact
- Steps to reproduce
- Affected version or commit, if known

We will acknowledge the report and work on a fix before any public disclosure.

## Scope notes

Cirrus is self-hosted. Treat `CIRRUS_SECRET`, account passwords, Subsonic credentials, and Cloudflare Access service-token secrets as production secrets. Anyone who can reach an open Cirrus instance can try to sign in; keep registration off (`CIRRUS_ALLOW_REGISTER=false`) unless you intend public signup.
