/** What the build screen says about the test cases of a build. Plain module, so it is tested without a browser. */

interface Line {
  name: string
  status: string
  detail: string
  /** Set on the line of one test case. */
  testCase?: string
}

/** `counts` is null for a build saved before the cases were counted. */
export function testSummary(rec: { checks?: readonly Line[]; extraCases?: { box: string; added: number; problems: string[] }[] }): { counts: string | null; untested: string[] } {
  const cases = (rec.checks ?? []).filter((c) => c.testCase)
  if (!cases.length && !rec.extraCases) return { counts: null, untested: [] }
  const n = (status: string) => cases.filter((c) => c.status === status).length
  const added = (rec.extraCases ?? []).reduce((sum, x) => sum + x.added, 0)
  return {
    counts: `${n('pass')} passed, ${n('fail')} failed, ${n('not run')} not run.${added ? ` ${added} written by AI for this build.` : ''}`,
    untested: [...cases.filter((c) => c.status === 'not run').map((c) => `${c.name}: ${c.detail}`), ...(rec.extraCases ?? []).flatMap((x) => x.problems.map((p) => `${x.box}: ${p}`))],
  }
}
