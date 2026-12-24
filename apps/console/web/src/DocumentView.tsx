/** Opens the original of a document a run was given: `Readable` shows its name as a button where this is around it. */
import { useEffect, useState, type ReactNode } from 'react'
import { fetchFile, saveBlob } from './api'
import { OpenDocument, type DocumentRef } from './Readable'
import { Spinner, useDialog } from './ui'

export function RunDocuments({ runId, children }: { runId: string; children: ReactNode }) {
  const [doc, setDoc] = useState<DocumentRef>()
  return (
    <OpenDocument.Provider value={setDoc}>
      {children}
      {doc && <DocumentDialog key={doc.ref} doc={doc} path={`/v1/runs/${runId}/document?ref=${encodeURIComponent(doc.ref)}`} onClose={() => setDoc(undefined)} />}
    </OpenDocument.Provider>
  )
}

function DocumentDialog({ doc, path, onClose }: { doc: DocumentRef; path: string; onClose: () => void }) {
  const dialog = useDialog<HTMLDivElement>()
  const [file, setFile] = useState<{ blob: Blob; url: string; text?: string }>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    let url = ''
    let gone = false
    fetchFile(path).then(async (blob) => {
      const text = blob.type.startsWith('text/plain') ? await blob.text() : undefined
      if (gone) return
      url = URL.createObjectURL(blob)
      setFile({ blob, url, text })
    }).catch((e: Error) => !gone && setError(e.message))
    return () => { gone = true; if (url) URL.revokeObjectURL(url) }
  }, [path])
  const kind = file?.blob.type ?? ''
  return (
    <div ref={dialog} className="modal" role="dialog" aria-modal="true" aria-labelledby="doc-title" onKeyDown={(e) => e.key === 'Escape' && onClose()} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="card doc-view">
        <h2 id="doc-title" className="op-wrap">{doc.name}</h2>
        <p className="muted small">The original as it came in, with the values the run page hides.</p>
        {error ? <div className="notice bad" role="alert">{error}</div>
          : !file ? <p role="status"><Spinner /> Opening the document</p>
            : file.text !== undefined ? <pre className="doc-text">{file.text}</pre>
              : kind.startsWith('image/') ? <img src={file.url} alt={doc.name} />
                : kind === 'application/pdf' ? <iframe src={file.url} title={doc.name} />
                  : <p>This kind of file cannot be shown here. Save a copy to open it.</p>}
        <div className="row">
          {file && <button type="button" className="pri" onClick={() => saveBlob(file.blob, doc.name)}>Save a copy</button>}
          <button type="button" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  )
}
