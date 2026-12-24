import { describe, it, expect } from 'vitest'
import { Annotation, StateGraph, START, END, Send, Command, interrupt, isGraphInterrupt } from '@langchain/langgraph'
import { createPgliteDatabase, migrate } from '@ap/adapters'
import { DbCheckpointSaver } from '../src/checkpointer.ts'

const State = Annotation.Root({
  log: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  answer: Annotation<string | undefined>(),
  results: Annotation<number[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  items: Annotation<number[]>(),
  value: Annotation<number>(),
})

function build(saver: any, counter: { a: number }) {
  return new StateGraph(State)
    .addNode('a', async () => {
      counter.a++
      return { log: ['a'] }
    })
    .addNode('ask', async () => {
      const ans = interrupt({ question: 'ok?' })
      return { log: ['ask'], answer: String(ans) }
    })
    .addNode('b', async (s: any) => ({ log: ['b:' + s.answer] }))
    .addEdge(START, 'a')
    .addEdge('a', 'ask')
    .addEdge('ask', 'b')
    .addEdge('b', END)
    .compile({ checkpointer: saver })
}

describe('LangGraph JS spike (v1.7)', () => {
  it('interrupt survives a restart with the database checkpointer', async () => {
    const root = await createPgliteDatabase()
    await migrate(root)
    await root.query(`insert into tenants (id,name) values ('t','T')`)
    const db = root.forTenant('t')
    const cfg = { configurable: { thread_id: 'run1' } }
    const c1 = { a: 0 }
    const g1 = build(new DbCheckpointSaver(db, 't'), c1)
    const first: any = await g1.invoke({ log: [] }, cfg)
    expect(first.__interrupt__?.[0]?.value).toEqual({ question: 'ok?' })
    // "restart": brand new graph and saver, same database
    const c2 = { a: 0 }
    const g2 = build(new DbCheckpointSaver(db, 't'), c2)
    const snap = await g2.getState(cfg)
    expect(snap.next).toEqual(['ask'])
    const done: any = await g2.invoke(new Command({ resume: 'yes' }), cfg)
    expect(done.log).toEqual(['a', 'ask', 'b:yes'])
    expect(c2.a).toBe(0) // node a was not run again
    await root.close()
  })

  it('Send fans out, reducer joins; fork from an earlier checkpoint', async () => {
    const saver = new DbCheckpointSaver((await (async () => {
      const root = await createPgliteDatabase(); await migrate(root)
      await root.query(`insert into tenants (id,name) values ('t','T')`)
      return root.forTenant('t')
    })()), 't')
    const g = new StateGraph(State)
      .addNode('split', async () => ({ log: ['split'] }))
      .addNode('work', async (s: any) => ({ results: [s.value * 2] }))
      .addNode('join', async (s: any) => ({ log: ['sum:' + s.results.reduce((a: number, b: number) => a + b, 0)] }))
      .addEdge(START, 'split')
      .addConditionalEdges('split', (s: any) => s.items.map((v: number) => new Send('work', { value: v })), ['work'])
      .addEdge('work', 'join')
      .addEdge('join', END)
      .compile({ checkpointer: saver })
    const cfg = { configurable: { thread_id: 'fan' } }
    const out: any = await g.invoke({ items: [1, 2, 3] }, cfg)
    expect(out.log).toEqual(['split', 'sum:12'])
    const hist: any[] = []
    for await (const h of g.getStateHistory(cfg)) hist.push(h)
    expect(hist).toHaveLength(2) // our saver keeps the newest checkpoint and its parent, no older ones
    // fork: go back to the checkpoint before "join" and change the state
    const before = hist.find((h) => h.next?.includes('join'))
    expect(before).toBeTruthy()
    const forked = await g.updateState(before.config, { results: [100] })
    const again: any = await g.invoke(null, forked)
    expect(Number(again.log.at(-1).slice(4))).toBeGreaterThanOrEqual(112)
    expect(isGraphInterrupt).toBeTypeOf('function')
  })
})
