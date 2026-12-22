# @ap/builder

The Ask AI builder behind Code Hands AI.

- `spec.ts`: the process spec and how patches change it.
- `interview.ts`: the interview state machine (checklist, question rules, one turn with a provider).
- `catalog.ts`: the component library as text for prompts.
- `generate.ts`: spec to files (workflow.yaml, schemas, contracts, test cases, prompt seeds, connection names). No AI.
- `client.ts`: writes `clients/NAME/`, keeps hand edits, runs the compiler check in plain words, loads accepted components.
- `build.ts`: Build it. Sandboxed working copy, provider run, type check, component tests, diff, accept or reject.
- `graph.ts`: a workflow as boxes and arrows with a left to right layout, for the canvas.
- `store.ts`: interviews saved as JSON files.

Read [docs/builder.md](../../docs/builder.md) for how it fits together. Tests: `pnpm test packages/builder`.
