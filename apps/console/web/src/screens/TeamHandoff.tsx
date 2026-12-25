import { useState } from 'react'
import { go, POST, useGet } from '../api'
import { Button, Card, LinkButton, Notice, toast } from '../ui'
import type { Current, ProjectsInfo } from './Projects'

export function TeamHandoff({ tenant, name, project }: { tenant: string; name: string; project?: ProjectsInfo['current'] }) {
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const repo = useGet<Current>(open && project ? '/api/projects/current' : null)
  const status = repo.data?.project.key === project?.key ? repo.data?.status : undefined
  const folder = `clients/${tenant}/${name}/`
  const pending = status?.files.filter(file => file.path.startsWith(folder))
  const resume = async () => {
    setBusy(true)
    try {
      const r = await POST<{ id: string }>(`/api/clients/${encodeURIComponent(name)}/continue`, { projectKey: project?.key })
      go(`/ask/${r.id}`)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Team handoff" actions={<Button icon="sparkles" loading={busy} disabled={busy} onClick={() => void resume()}>Continue from files</Button>}>
      <p>Start a new Ask AI conversation from the saved plan, checklist and locked steps. Choose a model before sending a message. Earlier chats stay on the original computer.</p>
      <details onToggle={event => setOpen(event.currentTarget.open)}>
        <summary>Share this workflow with a teammate</summary>
        <p>Accept the code you want to keep. Include the whole workflow folder and its hidden <code>.jiffy</code> records. Check prompts and sample data before sharing.</p>
        {project ? <>
          <code>{folder}</code>
          {repo.error && <Notice tone="warn">Git status is unavailable. Check the project folder.</Notice>}
          {status && <p>{!status.isRepo ? 'This project has no Git repository.' : pending?.length
            ? `Uncommitted workflow files (${pending.length}). Review the specification and generated code together in Projects.`
            : 'Git reports no pending changes in this folder. Check that all required files are tracked.'}</p>}
          {status?.isRepo && <p>{!status.remote ? 'Create a private repository in Projects after committing.' : status.ahead
            ? `Local commits awaiting push (${status.ahead}). Check the remote is private first.`
            : 'Verify the remote is private and your teammate can access the branch.'}</p>}
          <div className="row"><LinkButton href="#/projects" icon="gitCommit">Review project in Git</LinkButton><Button onClick={repo.reload}>Refresh</Button></div>
        </> : <p>Keep your workspace in a separate private repository outside the public platform. The console reads the clients folder configured by <code>JIFFY_CLIENTS_DIR</code>.</p>}
        <p>Your teammate can clone the repository, open the project in the same workspace and choose <b>Continue from files</b>. Each person connects their own providers and services.</p>
      </details>
    </Card>
  )
}
