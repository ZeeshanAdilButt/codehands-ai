# The Code Hands AI desktop app

A Windows app that runs everything on one machine for one person: the console, the API, the workers, the schedules loop, the alert check and the database. It needs no source checkout, no `pnpm` and no build at the first start.

## Start it

Run `Code Hands AI.exe` from the app folder (on this machine: `C:\CodeHandsAI\Code Hands AI.exe`). A window opens (on Projects until a project is open, then on Home) and a tray icon appears. Closing the window hides it to the tray; the tray menu has:

| Item | What it does |
| --- | --- |
| Open Code Hands AI | Shows the window |
| Start, Stop | Starts or stops the server (the database is closed cleanly on Stop) |
| Start with Windows | Off by default. Asks first and says what changes (see below) |
| Open data folder | Opens `%APPDATA%\Code Hands AI` |
| Quit | Stops the server and exits |

`"Code Hands AI.exe" --quit` asks the running app to stop everything and exit. A second launch only brings the window forward (one instance).

## Where things are

| What | Where |
| --- | --- |
| Database, files, vault, AI settings, interviews, build copies, run index | `%APPDATA%\Code Hands AI\data\` (per project state under `projects\<key>\`) |
| Server log | `%APPDATA%\Code Hands AI\logs\server.log` |
| Shell settings (last port, start on login) | `%APPDATA%\Code Hands AI\shell-settings.json` |
| Your projects | wherever you put them; the default is `Documents\Code Hands AI\projects` |

Nothing from a project ever lands in the app folder, and nothing from the app's data lands in a project folder.

## Start with Windows (off by default)

The app never changes the startup list by itself. The tray item "Start with Windows" asks for a confirmation that says exactly what changes, then adds one startup entry for your account. Turn it off the same way. If you prefer to do it by hand, these one-line commands are the exact equivalent (run them yourself in PowerShell, the app does not run them):

```powershell
# start with Windows: on
New-ItemProperty -Path HKCU:\Software\Microsoft\Windows\CurrentVersion\Run -Name "Code Hands AI" -Value '"C:\CodeHandsAI\Code Hands AI.exe" --hidden' -PropertyType String -Force
# start with Windows: off
Remove-ItemProperty -Path HKCU:\Software\Microsoft\Windows\CurrentVersion\Run -Name "Code Hands AI"
# a Start menu shortcut
$s = (New-Object -ComObject WScript.Shell).CreateShortcut("$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Code Hands AI.lnk"); $s.TargetPath = "C:\CodeHandsAI\Code Hands AI.exe"; $s.Save()
```

## Sign-in on a single-user machine

The shell makes a random secret for every launch of the server and keeps it. It trades the secret for a session over a local request and puts the session cookie into its own window only. No web page ever sees the secret, so there is no password page. This is **desktop mode**, a separate switch (`desktop` option of `createConsoleApp`) that only the desktop server turns on. It is off in `pnpm start` and in any hosted deployment, where sign-in, workspaces, invitations and the client view work as before ([accounts.md](accounts.md)).

In desktop mode the server also:

- binds to `127.0.0.1` only and answers only a request whose `Host` is exactly `127.0.0.1:PORT` (so `localhost`, other names and a DNS rebinding page are refused);
- refuses any request that names another `Origin`, or that the browser marks as cross-site or same-site-other-port (`Sec-Fetch-Site`), reads included;
- refuses a write that does not say where it comes from, answers no preflight and adds no CORS header.

## Projects

The first screen until a project is open (after that the first screen is Home, and Projects is one click away). A project is a folder with its own git repository. The whole console (Ask AI, `workflow.yaml`, schemas, prompts, tests, components, the Code tab, canvas editing, Build it) reads and writes in `<project>\clients\<workspace>\<name>\` of the open project. Without desktop mode the root stays the repository's own `clients` folder, as before.

**New project**: a name, a location (default `Documents\Code Hands AI\projects`) and optionally a starting blueprint. The app makes the folder, runs `git init` (branch `main`), writes the scaffold (`.gitignore`, `README.md`, `CLAUDE.md`, `tsconfig.json`, `jiffy.project.json`, `clients/`, and a vendored copy of the component contract and `zod` in `.jiffy/sdk/` so type checks and tests work with no internet) and makes the first commit under your own git identity (`git config user.name` and `user.email`; if they are not set the app asks and saves them in that repository only). No co-author line, no tool credit.

**Open existing project**: pick a folder with a `jiffy.project.json`. Recent projects are remembered, and the last open one comes back at the next start.

**GitHub** is optional and off until you press "Create a private GitHub repo and push". A dialog names the account (from the `gh` CLI you already signed in with), the repository and its visibility (private by default) and needs a tick before it does anything. Pushing later is a separate button. Nothing is published automatically.

### Save and restore a workflow

1. Create a project outside the public platform checkout. Keep separate Git repositories for clients with different access needs.
2. **Generate files** saves the workflow under `clients/<workspace>/<workflow>/`. **Build it** runs your selected assistant in a working copy. Check the diff and tests, then choose **Accept** to copy the approved implementation into the project.
3. Select **Review workflow files** on the workflow page. This lists Git changes in that workflow, including generated definitions, schemas, prompts, fixtures, test cases, accepted components and the manifest. Check the contents for private data, untick anything unrelated and commit. For a smaller commit, **Commit these changes** after Accept selects only the accepted files.
4. Use **Projects** to check for remaining changes and review the repository and account before pushing. A local commit stays on this disk. Use an approved private remote or an encrypted backup for recovery on another machine.
5. To restore the files, clone that private repository and choose **Open existing project** at the folder containing `jiffy.project.json`. Set up connections again and run the checks. Git does not restore the app database, live prompt edits stored only there, run history, interviews or credentials. Back up app data separately with the server stopped.

### Use Codex

Check **Codex CLI** in AI settings. The app checks PATH, then the registered VS Code extension on Windows. **Ask with** selects the assistant for a managed build. **Open in Codex** in Projects starts an interactive terminal in the selected project. Its edits go directly into the working files and bypass the Build it review copy. Review and test them before committing. New projects include `AGENTS.md` pointing to the shared project instructions. Existing projects keep their own instructions.

**Runs** use the platform database in the app's data folder. Deploys and runs made from a project are also listed per project (`projects\<key>\runs.jsonl`, shown in the project card).

## How it is built

| Part | Choice |
| --- | --- |
| Shell | Electron 45.3.2 (`apps/desktop/src/main.ts`). Context isolation and sandbox on, no node integration, navigation locked to the console, a small preload bridge for a folder picker, sign-in again and Start |
| Packager | `@electron/packager` 20.3.0 with the Electron zip from the local download cache. It needs no other toolchain (no Visual Studio, Python or installer builder). The output is a folder with `Code Hands AI.exe`; `asar` is off because the server reads data files and starts programs from inside the folder |
| Server | One bundle, `server.mjs`, made with esbuild from `apps/desktop/src/server-main.ts`. It runs as a child of the shell using the app itself as Node (`ELECTRON_RUN_AS_NODE`). Only `@electric-sql/pglite` (its wasm), `esbuild` and `zod` ship as `node_modules` |
| Project components | Compiled at load time by esbuild, with `zod`, `@ap/core`, `@ap/components` and `@ap/ports` pointed at the running app's own copies, so there is one `zod` in the process |
| Type check | The native `tsc.exe` of TypeScript 7 ships in `tools\tsc` and runs against each project's vendored SDK |
| Files read at run time | `repo\` in the app folder has the layout of the repository for the blueprints, the sample data and the library sources (paths from `import.meta.url` are rewritten into it) |
| Stop | The shell writes `stop` to the server's stdin; it closes the workers, the schedules loop, the HTTP server and the database, removes its lock file and exits. A lock file stops a second server opening the same data |

## Build and package

```bash
pnpm install
pnpm desktop:package        # builds the web app and the bundles, then packages: apps/desktop/.build/out/Code Hands AI-win32-x64
pnpm desktop:verify         # drives the packaged app (see below)
```

`pnpm desktop:package` can be run again and again; both runs exit 0. Delete `apps/desktop/.build` when you no longer need it (about 320 MB).

`apps/desktop/scripts/verify.ts` launches the packaged exe with a temporary data folder, stand-in models and a stand-in `claude` on the PATH (nothing paid or real is called), drives the real window through the DevTools protocol and checks: health, the window loads, no password page, the origin and host checks, a new project is scaffolded and committed, an interview with a scripted model generates files into the project, Build it produces a diff that Accept writes and Commit commits, a sample run finishes, a second launch is refused, and a second app start on an empty data folder does the job the owner could not: New project, an interview from the order intake blueprint, Generate files (7 cases and 6 fixtures must be there), Run a test pressed on the workflow page in the window (finished, and the unknown product waits for a person), a finished run in Runs, then the same on a copy of the Northwind folder through "Add the blueprint's sample cases", Quit stops the server and frees the lock, a second start reuses the data. It saves screenshots at desktop width and 375 px.

## Not done

- Code signing and an installer (the folder runs as it is).
- Linux and macOS builds.
- One database per project: runs share the platform database and are indexed per project.
- Auto update.
