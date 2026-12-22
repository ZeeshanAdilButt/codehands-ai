# Acme Orders: how this project works

This is a Code Hands AI project. Workflows are folders of plain files that the Code Hands AI desktop app reads, checks and runs. You may be asked to read them, change them or write the code for one box.

## Layout

- `clients/<workspace>/<name>/workflow.yaml`: the boxes, the arrows and what each box receives. One folder per workflow.
- `clients/<workspace>/<name>/schemas/`: shared data shapes, one Zod file each, listed in `schemas/index.ts`.
- `clients/<workspace>/<name>/components/<folder>/<box>/`: one folder per box that needs code. `contract.ts` (Zod `config`, `input`, `output`), `README.md` (what it receives, returns and its exits), `component.ts` (the code), `tests/cases.yaml` (test cases).
- `clients/<workspace>/<name>/prompts/<key>.md`: the first version of each prompt. The live text is kept by the app.
- `clients/<workspace>/<name>/connections.yaml`: connection names and kinds only.
- `clients/<workspace>/<name>/spec.json` and `.jiffy/manifest.json`: what the interview learned, and the hashes of generated files. Do not hand edit them.
- `.jiffy/sdk/`: the vendored component contract and `zod`. Read it, never edit it.

## Writing a component

- `component.ts` default-exports `defineComponent({...})` from `@ap/components`. Use the shapes in the box's `contract.ts`.
- A component never imports another component, never opens a database or calls an API itself (ask `ctx` for a connection by name), and never knows the rest of the workflow.
- Return a plain object that fits `output`. To leave through a named exit, return `exit('port', output)` from `@ap/core`.
- Test cases live in `tests/cases.yaml`. A case with an object under `expect` is run for real; write more of them.
- Test helper: `import { runComponent } from '@ap/components'` runs a component with a stand-in context.

## Check your work

- Type check: `npx tsc -p tsconfig.json` in the project root (needs a `tsc`; the Code Hands AI app has its own and runs it for you in Build it).
- Stay inside the folder of the box you were asked to change. Do not edit `workflow.yaml`, `spec.json`, schemas or other boxes unless the task says so.

## Secrets

Never write a secret, key, token or password into any file here. Connections name a secret; the app keeps the value in its encrypted vault outside this folder.

## Git

- Commit in small steps with a plain message in the owner's words, under the owner's own git identity.
- Do not add co-author lines or tool credits to commit messages.
- Do not push unless the owner asks. Branch is `main`.
