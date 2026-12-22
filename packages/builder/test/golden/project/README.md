# Acme Orders

A Code Hands AI project: the workflows, data shapes, prompts, tests and components built for one set of clients.

## Layout

| Path | What it is |
| --- | --- |
| `clients/WORKSPACE/NAME/` | One workflow. `workflow.yaml`, `schemas/`, `prompts/`, `tests/`, `components/`, `connections.yaml`, `README.md` |
| `jiffy.project.json` | Marks this folder as a Code Hands AI project |
| `.jiffy/sdk/` | A copy of the component contract and `zod`, so type checks and tests run with no internet |
| `tsconfig.json` | Type check settings for the components |

Ask AI starts from the `order-intake` blueprint in this project unless you pick another.

## Work on it

1. Open this folder in Code Hands AI (Projects, Open existing project).
2. Ask AI: describe a process and answer the questions. The files appear under `clients/`.
3. Build it: writes the boxes the library lacks, in a copy, and shows the diff and the checks. Accept writes them here.
4. Commit these changes: commits the accepted files under your own git identity. Nothing is pushed until you press Push.

Run `npx tsc -p tsconfig.json` in this folder to type-check by hand.
