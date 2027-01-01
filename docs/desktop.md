# The Code Hands AI desktop app

A Windows app that runs everything on one machine for one person: the console, the API, the workers, the schedules loop, the alert check and the database. It needs no source checkout, no `pnpm` and no build at the first start.

## Start it

Run `Code Hands AI.exe` from the app folder (on this machine: `C:\CodeHandsAI\Code Hands AI.exe`). A window opens (on Projects until a project is open, then on Home) and a tray icon appears. Closing the window hides it to the tray; the tray menu has:

| Item | What it does |
| --- | --- |
| Open Code Hands AI | Shows the window |
| Start, Stop | Starts or stops the server (the database is closed cleanly on Stop) |
| Start with Windows | Off by default. Asks first and says what changes (see below) |
| Open data folder | Opens `%APPDATA%\Code Hands AI` (the Store version has [its own](#the-microsoft-store-version)) |
| Back up data | Stops the server, copies the data folder to a folder you choose, starts again (see below) |
| Quit | Stops the server and exits. Asks first when a run is working |

`"Code Hands AI.exe" --quit` asks the running app to stop everything and exit. A second launch only brings the window forward (one instance).

## Where things are

| What | Where |
| --- | --- |
| Database, files, vault, AI settings, interviews, build copies, run index | `%APPDATA%\Code Hands AI\data\` (per project state under `projects\<key>\`) |
| Server log | `%APPDATA%\Code Hands AI\logs\server.log` |
| Shell settings (last port, start on login) | `%APPDATA%\Code Hands AI\shell-settings.json` |
| Your projects | wherever you put them; the default is `Documents\Code Hands AI\projects` |

Nothing from a project ever lands in the app folder, and nothing from the app's data lands in a project folder.

**The first start** can take a few minutes on a busy computer. The starting screen names the step under way, and the app waits as long as the server keeps reporting steps (up to 10 minutes in all).

**A run that was cut off** by Quit, a crash or a shutdown is taken up again as soon as the app starts (built-in database only). One that is cut off three times is marked failed, so that work which brings the app down cannot do it for ever.

**Logs.** `server.log` and `shell.log` are set aside as `.1` at the next start once they pass 10 MB. A log that cannot be written does not stop the app.

**Your own Postgres.** Setup, Database tests one and saves it for the next start (see [console.md](console.md#choosing-the-database)). Switch with Stop then Start in the tray; closing the window only hides it. `DATABASE_URL` in your Windows environment wins over the saved choice. If that database cannot be reached the app does not start, says why, and offers **Use the built-in database**. The saved choice is renamed to `database.enc.json.set-aside`, not deleted. A `DATABASE_URL` variable is only ignored until the app is closed, so remove it from Windows to make the switch last. On a database that already has people but no `owner@codehands.local`, the app shows the sign-in page: use an account from that database.

## Start with Windows (off by default)

The app never changes the startup list by itself. The tray item "Start with Windows" asks for a confirmation that says exactly what changes, then adds one startup entry for your account. Turn it off the same way. The entry is called "Code Hands AI"; one that an older version made as "electron.app.Code Hands AI" shows as on and is removed when you turn it off. If you prefer to do it by hand, these one-line commands are the exact equivalent (run them yourself in PowerShell, the app does not run them):

```powershell
# start with Windows: on
New-ItemProperty -Path HKCU:\Software\Microsoft\Windows\CurrentVersion\Run -Name "Code Hands AI" -Value '"C:\CodeHandsAI\Code Hands AI.exe" --hidden' -PropertyType String -Force
# start with Windows: off
Remove-ItemProperty -Path HKCU:\Software\Microsoft\Windows\CurrentVersion\Run -Name "Code Hands AI"
# a Start menu shortcut
$s = (New-Object -ComObject WScript.Shell).CreateShortcut("$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Code Hands AI.lnk"); $s.TargetPath = "C:\CodeHandsAI\Code Hands AI.exe"; $s.Save()
```

## Back up and restore

**Back up data** in the tray makes a folder `Code Hands AI backup <date time>` in the place you choose (not inside the data folder). It holds the database, documents, vaults **with their keys**, AI settings and interviews, so keep it as private as the computer itself. It does not hold your project folders (they are yours, in git) or a Postgres of your own (use that server's tools, and `pnpm ops backup` from a source checkout).

To restore:

1. Quit the app.
2. Rename `%APPDATA%\Code Hands AI\data` to `data-old` (keep it until you have checked the result).
3. Copy the backup folder to `%APPDATA%\Code Hands AI` and name the copy `data`.
4. Start the app.

```powershell
$d = "$env:APPDATA\Code Hands AI"
Rename-Item "$d\data" "data-old"
Copy-Item "D:\backups\Code Hands AI backup 2026-01-02 03-04-05" "$d\data" -Recurse
```

The key for hidden run values is the file `data\platform\db.execution-key` (it serves a Postgres chosen on screen too). If it is missing or is not the right one while the database holds hidden values, the app says so and does not start: put the file back from a backup. If it is really gone, start once with the environment variable `AP_ACCEPT_NEW_EXECUTION_KEY` set to `1`; the old hidden values stay unreadable.

A vault saved with `JIFFY_VAULT_KEY` set needs the same value on the computer that restores it.

**Before an upgrade** of the built-in database the app copies it to `data\platform\db-before-upgrade` and keeps the last such copy. If the copy cannot be made, nothing is upgraded. The copy is the old database as it was: a Slack address an older version kept on an alert rule can still be read in it, so make a new address in Slack, or delete the copy once you are sure of the upgrade. To go back to it: Quit, rename `data\platform\db` to `db-failed`, rename `db-before-upgrade` to `db`, and start the **older** version of the app (the new one would upgrade it again).

## Upgrading and going back

The app does not update itself. To upgrade: **Back up data** (above), quit, keep the old app folder, unzip the new release into a new folder and start it. To check the download first, compare `Get-FileHash <zip> -Algorithm SHA256` with its line in `SHA256SUMS` from the same release. The account menu shows the version that runs.

To go back: quit and start the old folder. It refuses to start, and says so, when the new version changed the database in a way it cannot use: then restore the copy from before the upgrade (above). Release notes (`CHANGELOG.md`) say for each release whether going back is safe.

## Sign-in on a single-user machine

The shell makes a random secret for every launch of the server and keeps it. It trades the secret for a session over a local request and puts the session cookie into its own window only. No web page ever sees the secret, so there is no password page. This is **desktop mode**, a separate switch (`desktop` option of `createConsoleApp`) that only the desktop server turns on. It is off in `pnpm start` and in any hosted deployment, where sign-in, workspaces, invitations and the client view work as before ([accounts.md](accounts.md)).

In desktop mode the server also:

- binds to `127.0.0.1` only and answers only a request whose `Host` is exactly `127.0.0.1:PORT` (so `localhost`, other names and a DNS rebinding page are refused);
- refuses any request that names another `Origin`, or that the browser marks as cross-site or same-site-other-port (`Sec-Fetch-Site`), reads included. The one exception is the way back from Google when you connect Gmail: it opens in your own browser, is accepted only with the one-time state the app issued, and answers with a small page that says to go back to the app;
- refuses a write that does not say where it comes from, answers no preflight and adds no CORS header.

## Projects

The app starts with a project open: the last one used, or, on the first start, one it makes in the default location and calls "My workspace". It makes none while git is missing or has no name and email for you. Projects is then the first screen until a project is open (after that the first screen is Home, and Projects is one click away). Until then Settings and Blueprints open as usual; every other entry of the menu shows Projects with a line that says it needs a project. A project is a folder with its own git repository. The whole console (Ask AI, `workflow.yaml`, schemas, prompts, tests, components, the Code tab, canvas editing, Build it) reads and writes in `<project>\clients\<workspace>\<name>\` of the open project. Without desktop mode the root stays the repository's own `clients` folder, as before.

**New project**: a name, a location (default `Documents\Code Hands AI\projects`) and optionally a starting blueprint. The app makes the folder, runs `git init` (branch `main`), writes the scaffold (`.gitignore`, `README.md`, `CLAUDE.md`, `tsconfig.json`, `jiffy.project.json`, `clients/`, and a vendored copy of the component contract and `zod` in `.jiffy/sdk/` so type checks and tests work with no internet) and makes the first commit under your own git identity (`git config user.name` and `user.email`; if they are not set the app asks and saves them in that repository only). No co-author line, no tool credit.

**What goes to git**: workflows, schemas, prompts, tests, code and the sample files in `fixtures/`. What a run reads or makes (emails, attachments, PDFs) is kept in the data folder of the app and never in the project. The `.gitignore` of a new project also keeps out PDF, Word, Excel, PowerPoint and ZIP files that somebody puts there by hand, except in `fixtures/`; a project made before has the `.gitignore` it was made with.

**Open existing project**: pick a folder with a `jiffy.project.json`. Recent projects are remembered, and the last open one comes back at the next start.

**GitHub** is optional and off until you press "Create a private GitHub repo and push". A dialog names the account (from the `gh` CLI you already signed in with), the repository and its visibility (private by default) and needs a tick before it does anything. Pushing later is a separate button. Nothing is published automatically.

### Save and restore a workflow

1. Create a project outside the public platform checkout. Keep separate Git repositories for clients with different access needs.
2. **Write the workflow** saves the workflow under `clients/<workspace>/<workflow>/`. **Build it** runs your selected assistant in a working copy. Check the diff and tests, then choose **Accept** to copy the approved implementation into the project.
3. Select **Review workflow files** on the workflow page. This lists Git changes in that workflow, including generated definitions, schemas, prompts, fixtures, test cases, accepted components and the manifest. Check the contents for private data, untick anything unrelated and commit. For a smaller commit, **Commit these changes** after Accept selects only the accepted files.
4. Use **Projects** to check for remaining changes and review the repository and account before pushing. A local commit stays on this disk. Use an approved private remote or an encrypted backup for recovery on another machine.
5. To restore the files, clone that private repository and choose **Open existing project** at the folder containing `jiffy.project.json`. Set up connections again and run the checks. Git does not restore the app database, live prompt edits stored only there, run history, interviews or credentials. Back up app data separately with the server stopped.

### Use Codex

Check **Codex CLI** in AI settings. The app checks PATH, then the registered VS Code extension on Windows. **Ask with** selects the assistant for a managed build. **Open in Codex** in Projects starts an interactive terminal in the selected project. Its edits go directly into the working files and bypass the Build it review copy. Review and test them before committing. The terminal of **Open in Codex** and of **Open in Claude Code** gets the usual names every program needs and the assistant's own (`OPENAI_` and `CODEX_`, or `ANTHROPIC_` and `CLAUDE_`), none of the app's keys; anything else the assistant needs goes in its own settings. New projects include `AGENTS.md` pointing to the shared project instructions. Existing projects keep their own instructions.

**Runs** use the platform database in the app's data folder. Deploys and runs made from a project are also listed per project (`projects\<key>\runs.jsonl`, shown in the project card).

**Switching while something runs**: work that was started in a project, such as an answer of Ask AI, is saved in that project, also when you open another one meanwhile. Open the first project again to see it.

## Licence and Pro (off by default)

The app can sell a licence through [Polar](https://polar.sh). What a licence adds is the **client report**: the button on the Cost screen that saves one page with your company name and the runs, results and decisions of a workspace. Everything that was free stays free. Without the settings below there is no Licence screen and no report button.

| Variable | Value |
| --- | --- |
| `JIFFY_POLAR_ORGANIZATION` | The organization id from Polar, Settings, General |
| `JIFFY_POLAR_SERVER` | `sandbox` (nothing costs money) or `production` |
| `JIFFY_POLAR_BENEFIT` | The id of the License Keys benefit. A build for production needs it, or a key of any other product would work too |
| `JIFFY_POLAR_CHECKOUT` | The checkout link, for the **Get a licence** button |

None of them is a secret. Set when `pnpm desktop:package` runs, they are written into the app (`licence.json`), and the build stops at a wrong value. The app reads them from the environment only when it was built without them. There a wrong value leaves the screen out and is named in `server.log`.

**Set up the sandbox once**

1. In [sandbox.polar.sh](https://sandbox.polar.sh/start) open Catalog, Benefits and make a benefit of the type **License Keys**. Turn on **Limit Activations**, for example 2 computers; without it a key works on any number of them.
2. **Make the benefit visible to customers, not private.** With a private benefit people pay and never see their key.
3. Make a product and select the benefit under **Automated Benefits**.
4. Make a checkout link under Catalog, Checkout Links, open it in a browser and pay with the test card `4242 4242 4242 4242`, any future date and any CVC.
5. Copy the key from the order page. It is also under the benefit, **License Keys**. The link itself is not the key.

**Try it in PowerShell**

```powershell
$env:JIFFY_POLAR_ORGANIZATION = "<organization id>"
$env:JIFFY_POLAR_SERVER = "sandbox"
pnpm desktop:package
```

Quit a running app in the tray, start the new one, open Settings, Licence, paste the key and press **Activate**.

**How it works**

- The app calls only the three addresses of Polar that need no access token (`activate`, `validate`, `deactivate`). Never put an access token in the app.
- Polar gets the key, the name shown on the screen for this computer, and the organization id. Later checks send the key, the ids of the organization and the benefit, and the number Polar gave this computer.
- The app asks again about once a day. Without internet the licence stays active for 14 days after the last yes, but not past the day it runs out.
- Only Polar's own "no" ends a licence. No internet, a proxy or a fault at Polar does not.
- **Remove the licence** gives the place back to the key, so it needs the internet.
- The licence is in `licence.enc.json` in the data folder, encrypted with `licence.key` next to it. A backup holds both.
- A licence of the sandbox does not count in an app that was built for `production`.
- A new Pro feature calls `c.licence.requirePro('The name of it')` in its route. Use it only for what is new.

**Before it is sold**

1. Decide the price, one payment or a subscription, and who owns the live Polar account.
2. In live Polar make the benefit, the product and the checkout link as above.
3. Set the four variables in the GitHub repository (Settings, Secrets and variables, Actions, Variables) with `production`, then release. `release.yml` passes them to the build.
4. Buy one licence for real and try it in the released app: activate, make a report, remove. Refund it.
5. Only then put the live checkout link into `site/public/pro.js`. That shows the Pro section on the start page and the Polar paragraph on the privacy page. Change the date on the privacy page and publish the site.

To stop selling, empty the link in `pro.js` and archive the checkout link in Polar. Licences that were sold keep working.

Anyone can build this app without the check, because the source is open.

## How it is built

| Part | Choice |
| --- | --- |
| Shell | Electron 45.3.2 (`apps/desktop/src/main.ts`). Context isolation and sandbox on, no node integration, navigation locked to the console, a small preload bridge for a folder picker, sign-in again and Start |
| Packager | `@electron/packager` 20.3.0 with the Electron zip from the local download cache. It needs no other toolchain (no Visual Studio, Python or installer builder). The output is a folder with `Code Hands AI.exe`; `asar` is off because the server reads data files and starts programs from inside the folder |
| Server | One bundle, `server.mjs`, made with esbuild from `apps/desktop/src/server-main.ts`. It runs as a child of the shell using the app itself as Node (`ELECTRON_RUN_AS_NODE`). Only `@electric-sql/pglite` (its wasm), `esbuild` and `zod` ship as `node_modules` |
| Project components | Compiled at load time by esbuild, with `zod`, `@ap/core`, `@ap/components` and `@ap/ports` pointed at the running app's own copies, so there is one `zod` in the process |
| Boxes apart | A project's own boxes run in processes of their own (the app itself as Node), with no file access and none of the app's environment. `AP_BOX_ISOLATION=off` puts them back inside the server ([Extending](extending.md)) |
| Type check | The native `tsc.exe` of TypeScript 7 ships in `tools\tsc` and runs against each project's vendored SDK |
| Files read at run time | `repo\` in the app folder has the layout of the repository for the blueprints, the sample data and the library sources (paths from `import.meta.url` are rewritten into it) |
| Stop | The shell writes `stop` to the server's stdin; it closes the workers, the schedules loop, the HTTP server and the database, removes `server.pid` and exits. A named pipe made from the data folder's path stops a second server opening the same data; Windows lets go of it when the process ends, so a power cut leaves nothing that blocks the next start. `server.pid` only names the running process |

## Build and package

```bash
pnpm install
pnpm desktop:package        # builds the web app and the bundles, then packages: apps/desktop/.build/out/Code Hands AI-win32-x64
pnpm desktop:verify         # drives the packaged app (see below)
```

`pnpm desktop:package` can be run again and again; both runs exit 0. Delete `apps/desktop/.build` when you no longer need it (about 320 MB).

`apps/desktop/scripts/verify.ts` launches the packaged exe with a temporary data folder, stand-in models and a stand-in `claude` on the PATH (nothing paid or real is called), drives the real window through the DevTools protocol and checks: health, the window loads, no password page, the origin and host checks, a new project is scaffolded and committed, an interview with a scripted model generates files into the project, Build it produces a diff that Accept writes and Commit commits, a sample run finishes, a second launch is refused, and a second app start on an empty data folder does the job the owner could not: New project, an interview from the order intake blueprint, Generate files (10 cases and 9 fixtures must be there), Run a test pressed on the workflow page in the window (finished, and the unknown product waits for a person), a finished run in Runs, then the same on a copy of the Northwind folder through "Add the blueprint's sample cases", Quit stops the server and frees the lock, a second start reuses the data. It saves screenshots at desktop width and 375 px.

## The Microsoft Store version

The Store signs the package itself, so people who install from the Store see no SmartScreen warning and it costs nothing. The version for the Store is built and not published yet.

```bash
pnpm desktop:package
pnpm desktop:store --name <identity name> --publisher "CN=..." --publisher-name "<shown name>"
```

The three values are in Partner Center under your app, Product identity, and have to match it exactly. The result is `apps/desktop/.build/store/CodeHandsAI-store.msix`, unsigned, ready to upload. It needs the Windows SDK (`makeappx.exe`, `makepri.exe`).

What differs from the zip:

| | Zip | Store |
| --- | --- | --- |
| Data folder | `%APPDATA%\Code Hands AI` | `%LOCALAPPDATA%\Packages\<package>\LocalState`. The two versions do not share data |
| Uninstalling | You delete the folders yourself | **Windows deletes the data folder too.** Use Back up data first. Project folders in Documents stay |
| Start with Windows | A tick in the tray menu | The tray item opens the Windows settings, where the app is in the startup list |
| Updates | Download the new zip | The Store installs them |
| Version number | `0.1.0` | `1.1.0.0`: the Store refuses a first number of 0 and keeps the last one for itself |

## Installer, signing and updates outside the Store: what is needed

None of these is built. The zip is an unsigned folder.

**Unsigned installer** (needs no certificate)

- Add `@electron/windows-installer` (Squirrel.Windows) as a development dependency and run it on the packaged folder.
- In `main.ts`, before the single instance lock, handle the `--squirrel-install`, `--squirrel-updated`, `--squirrel-uninstall` and `--squirrel-obsolete` starts: do the step and exit.
- Use the user model id Squirrel gives the shortcut, and point Start with Windows at `Update.exe --processStart "Code Hands AI.exe"`, because the program's folder changes with every version.

**Automatic updates**

- A code-signing certificate: Azure Trusted Signing, or an OV or EV certificate whose key is on a hardware token or in a cloud key store.
- A release address: a folder on an HTTPS server holding `RELEASES` and the `.nupkg` files, or public GitHub releases read through `update.electronjs.org`.
- A new version number in `apps/desktop/package.json` for every release.
- In the app: Electron's `autoUpdater` pointed at that address, stopping the server before `quitAndInstall`. The database is already copied aside before an upgrade.
- Signing through the `windowsSign` option of both `@electron/packager` and `@electron/windows-installer`.

The installer, the squirrel starts and an update from a local folder can be built and tested without a certificate. Only the publisher name and the SmartScreen reputation need the real one.

## Not done

- Code signing, an installer and automatic updates (see above).
- Linux and macOS builds.
- One database per project: runs share the platform database and are indexed per project.
