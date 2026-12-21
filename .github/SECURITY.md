# Security policy

## Supported versions

Until 1.0, only the latest 0.x release receives security fixes. Upgrade to the latest release to
receive fixes.

## Reporting a vulnerability

Report suspected vulnerabilities through [GitHub private vulnerability reporting](https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard/security/advisories/new)
or by email to [cve@kevinjohngallagher.com](mailto:cve@kevinjohngallagher.com). Never open a
public issue.

Please include the affected package version or commit, runtime and SQLite/Lucid versions, a concise
reproduction, and the impact you observed. Do not include live credentials or personal data.

The maintainer will acknowledge the report, confirm the affected versions, and agree a disclosure
date with you once a fix is ready.

## Verifying a release

For a downloaded `<tarball>.tgz`, run:

```sh
shasum -a 256 <tarball>.tgz
```

The resulting SHA-256 must match the value in the GitHub release notes for that version.

## Independent review

None yet.
