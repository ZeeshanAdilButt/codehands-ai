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
- A deployment stores the code of its own boxes and always runs that code, so saving or accepting code changes nothing
  that is deployed. A deployment made before holds no code: on the console, deploy the workflow again; a server still runs
  it from the client folder in `clients/` ([client boxes](docs/deploy.md#client-boxes)). Each box runs in a process of its own.
- A workflow has one page with the tabs Canvas, Code, Prompts, Tests, Runs, Versions and Settings. Code shows the real files
  of its folder, says what each is for and which step it belongs to, follows changes made in an editor, and opens the folder
  in VS Code, Explorer, Claude Code or Codex. Only the owner, on the computer the console runs on, can open programs.
- "Get the code" writes the folder of a workflow that has none, for example one from a blueprint.
- `pnpm ops export-workflow` and `import-workflow` move one deployment to another installation, code included.
- Backups hold the uploaded files too, and `deploy/restore.sh` puts both back.

### Changed

- A version refuses a database that a newer version changed in a way it cannot use, and says which.
- `deploy/restore.sh` keeps the database it replaces.
- A client's own box now runs in a process of its own (`docs/extending.md`): with `pnpm start` and `pnpm console`, in the
  desktop app, and on a server. It can no longer read server settings or files, and its `ports` must be a fixed list or a
  list taken from its settings: a box whose exits are worked out by another function does not load.
  `AP_BOX_ISOLATION=off` runs boxes inside the program as before, except on a server stack, which has no such setting.
- A client box with the name of a library box is refused. A workflow that names it does not compile and says why:
  give the box another name.
- A start stops when the key for hidden run values is missing or is not the one the database was sealed with. `AP_ACCEPT_NEW_EXECUTION_KEY=1` goes on without the old values.
- A connection set up with `https` sends nothing to an `http` address.
- Programs the server starts (the coding agent, git, the document reader, the AI programs) get a short list of environment
  variables, not all of the server's. A test command that needs another one names it in the runner's `passEnv` or `env`.
- Removing the last email trigger of a workspace also removes its stored Gmail sign-in, unless a live workflow uses it.
- Git ignores `clients/`, apart from the sample. Keep client folders in a private repository of your own.

### Removed

- The `code-change` blueprint and its five boxes: `triggers/code-task`, `agents/plan-change`, `code/run-coding-job`,
  `agents/review-diff` and `actions/open-pull-request`. A workflow made from it stops with "not in the library".

Rollback: there is no earlier release to go back to. Later releases can go back to this one unless they say otherwise.
