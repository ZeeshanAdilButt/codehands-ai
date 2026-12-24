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
- A server loads the client folders in `clients/`, and each box of them runs in a process of its own ([client boxes](docs/deploy.md#client-boxes)).

### Changed

- A version refuses a database that a newer version changed in a way it cannot use, and says which.
- `deploy/restore.sh` keeps the database it replaces.
- The desktop app runs a project's own boxes in processes of their own. A box whose exits are worked out by a function, or that needs something of the app's process, no longer loads there; `AP_BOX_ISOLATION=off` puts boxes back inside the app.
- A start stops when the key for hidden run values is missing or is not the one the database was sealed with. `AP_ACCEPT_NEW_EXECUTION_KEY=1` goes on without the old values.
- A connection set up with `https` sends nothing to an `http` address.

Rollback: there is no earlier release to go back to. Later releases can go back to this one unless they say otherwise.
