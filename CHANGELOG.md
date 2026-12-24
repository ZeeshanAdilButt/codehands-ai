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
- With `pnpm start` and `pnpm console`, a client's own box now runs in a process of its own (`docs/extending.md`). It can
  no longer read server settings or files, and its `ports` must be a fixed list or a list taken from its settings.
  `AP_BOX_ISOLATION=off` runs it inside the server as before.
- A client box with the name of a library box is refused. A workflow that names it does not compile and says why:
  give the box another name.

### Removed

- The `code-change` blueprint and its five boxes: `triggers/code-task`, `agents/plan-change`, `code/run-coding-job`,
  `agents/review-diff` and `actions/open-pull-request`. A workflow made from it stops with "not in the library".

Rollback: there is no earlier release to go back to. Later releases can go back to this one unless they say otherwise.
