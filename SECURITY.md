# Security Policy

## Reporting a vulnerability

**Do NOT open a public GitHub issue for security reports.**

There are two private channels:

1. **Preferred — GitHub Security Advisories.** Open a draft advisory at
   <https://github.com/IngeniumFramework/Ingenium/security/advisories/new>.
   Maintainers receive a notification and the advisory remains private
   until publication.
2. **Email.** Send a description and reproduction to
   `security@ingenium.dev`. Please encrypt sensitive details if you
   have a maintainer's PGP key available.

Include in your report:

- Affected package(s) and version(s).
- A minimal reproduction (curl invocation, code snippet, or test case).
- Impact assessment — what an attacker can do, under what assumptions.
- Any mitigations / workarounds you've identified.

We will acknowledge receipt within **3 business days** and provide a
substantive response (assessment + initial remediation plan) within
**10 business days**.

## Disclosure timeline

We follow a **90-day coordinated disclosure** window from the date of
acknowledgement. This is the standard timeline used by major security
research programs (e.g. Project Zero, OSS-Fuzz).

Within the 90 days we will:

1. Validate the report and assign a severity (CVSS v3.1).
2. Develop a fix and prepare a release.
3. Coordinate with the reporter on disclosure timing.
4. Publish a security advisory and a patched release.
5. Request a CVE for high / critical severity issues.

If a fix is not feasible within 90 days we will request an extension from
the reporter and document the reasoning publicly when the issue is
disclosed.

## Supported versions

Before `1.0.0`, only the latest published release receives security updates.
Once `1.0.0` ships, support expands to the previous major.

| Version              | Supported          |
| -------------------- | ------------------ |
| Latest `0.0.x`       | :white_check_mark: |
| Any earlier release  | :x:                |

## Scope

In scope:

- The packages published from this repository
  (`ingenium`, `ingenium-auth`, `ingenium-bun`, `ingenium-cli`,
  `ingenium-compat`, `ingenium-otel`, `ingenium-redis`).
- The CLI and its scaffolded templates.
- Documentation that asserts security behavior (e.g. `sessionMiddleware`
  signing, `cors` defaults, `rateLimit` key generation).

Out of scope:

- Third-party packages (Zod, ws, etc.) used as peer dependencies — report
  upstream.
- The benchmark, example and demo apps under `benchmarks/`, `examples/` and
  `apps/`, which are not published to npm.
- Behavior that requires a maliciously configured deployment
  (e.g. `trustProxy: true` behind no proxy, `dotfiles: 'allow'`,
  `rateLimit` with `keyGenerator: () => 'static'`).

## Supply chain

- The published packages have no runtime `dependencies`, only peer
  dependencies, and no install scripts. Installing them runs no code.
- CI installs with `npm ci --ignore-scripts`. No dependency of this repository
  needs an install script; `.npmrc` makes npm 11 and later refuse new ones that
  have not been reviewed, and refuse versions younger than 7 days when resolving.
- Every push, and a daily job, checks the lockfile (registry host, sha512
  integrity, install scripts, OSV malware reports), registry signatures and
  `npm audit`.
- GitHub Actions are pinned to full commit SHAs.
- `publish.yml` publishes through npm trusted publishing with provenance. For a
  version published that way, `npm audit signatures` in your project verifies
  the attestation. Provenance shows where a package was built, not that the
  source was benign.

## Acknowledgements

We credit reporters in the published advisory unless anonymity is
requested.
