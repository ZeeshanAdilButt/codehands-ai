# Changelog

What changes in each release. The form is [Keep a Changelog](https://keepachangelog.com/); versions follow
[semantic versioning](https://semver.org/). Every release has a `Rollback:` line. A release that removes a component
from the library, or makes bundles that an older version cannot run, says so.

## [0.1.0]

The first numbered release.

### Added

- One version number, shown in the account menu, by `GET /v1/auth/me` and by `pnpm ops version`.
- `deploy/upgrade.sh` upgrades a compose server with a backup first and goes back when it fails.
- Released images and the desktop app, with checksums and a list of what is in them.

### Changed

- A version refuses a database that a newer version changed in a way it cannot use, and says which.
- `deploy/restore.sh` keeps the database it replaces.

Rollback: there is no earlier release to go back to. Later releases can go back to this one unless they say otherwise.
