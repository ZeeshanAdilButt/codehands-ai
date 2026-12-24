# Spikes

Findings from small experiments, so later work does not repeat them. Each one is also kept as a test.

## 1. LangGraph JS 1.7.4 (`@langchain/langgraph`, checkpoint package 1.2.2)

Test: `packages/runtime/test/spike-langgraph.test.ts`. Checked by running the installed package (the type
definitions and the source of its `MemorySaver` were read in `node_modules`); the online docs were not
re-fetched in this session, so re-check names if a newer major version is installed.

| Question | Finding |
| --- | --- |
| Pause for a person | `interrupt(value)` inside a node. The `invoke` result then carries `__interrupt__: [{ value }]`. `getState(cfg).next` lists the paused node. |
| Resume | `graph.invoke(new Command({ resume: answer }), cfg)`. `interrupt()` returns the answer. The paused node runs again from its first line, so code before `interrupt()` must be safe to repeat (we write events with a key so they are stored once). Nodes that finished earlier are not run again. |
| Survives a restart | Yes. A new graph object with a new saver on the same database reads the checkpoint and resumes. Proven with `DbCheckpointSaver`. |
| Checkpointer for Postgres | The official `@langchain/langgraph-checkpoint-postgres` needs a `pg` connection. PGlite is one embedded connection, so tests cannot use it. We wrote `DbCheckpointSaver`, a `MemorySaver` subclass that loads a thread from our `checkpoints` and `checkpoint_writes` tables on first use and writes every change through. It works on any `Database` port (PGlite or real Postgres) and carries `tenant_id`. It touches two private fields of `MemorySaver` (`storage`, `writes`), so the spike test is the guard when LangGraph is upgraded. |
| Fan out and join | `addConditionalEdges(src, fn)` where `fn` returns `new Send('node', payload)[]`, plus a reducer channel, works. The join node runs once after all branches. |
| Per-item chains inside a for-each | A Send branch carries its own payload only into the node it targets. A chain of several boxes per item, with a Review inside, would need a subgraph per item and parallel interrupts. We chose a sequential cursor loop instead (see `runtime/src/compile.ts`): the for-each box feeds items one at a time into the body, which is a normal part of the graph, and the loop edge returns to it. Reviews inside a body therefore work with plain checkpoints. Cost: items of one run are processed one after another, and a waiting review blocks the next item. `Send` stays available for future parallel single-box fan-out. |
| Fork from a checkpoint | `getStateHistory(cfg)` lists checkpoints newest first. `updateState(checkpointConfig, values)` creates a new checkpoint on that point, and `invoke(null, newConfig)` continues from it. Values go through the reducers, so a list channel **appends**; do not use it to replace a list. (The product now keeps only the last two checkpoints of a run, so it could not fork from an older one.) |
| Replay in our runtime | Not built on forking. Replay re-runs the compiled graph in a new run id with a recorder that answers calls from the record. It needs no checkpoint of the old run, so it also works after the old checkpoints are pruned. |

## 2. Run queue: pg-boss or Graphile Worker?

Pick: **pg-boss for production, behind our own `Queue` port.** Reason it is not what the tests use: both
libraries open their own `pg` connections (several, with `LISTEN/NOTIFY` and advisory locks). PGlite is a
single embedded connection with no wire server in our test setup, so neither library can run on it. We
therefore ship `PgQueue` (`adapters/src/queue.ts`): a table with `FOR UPDATE SKIP LOCKED` claiming, a
dedupe key, retry with delay and a per-tenant concurrency limit. It uses only the `Database` port, so it
runs on PGlite and on real Postgres, and the same tests cover it. Moving to pg-boss later means writing one
adapter that implements `Queue`; nothing else changes. pg-boss over Graphile Worker because it has
built-in singleton keys, delayed jobs, priorities and archive tables, and it is plain SQL (no extension).
