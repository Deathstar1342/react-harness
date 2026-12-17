import { useEffect, useRef, useState } from 'react';
import { ExternalLink, FileCode2, RefreshCw, X } from 'lucide-react';
import type { ChangePreview, ProjectChanges } from '../shared/types';
import { errorText, id, post, request } from './api';
import { Modal } from './Modal';

function DiffText({text}: {text:string}) {
  return <pre className="change-diff">{text.split('\n').map((line,index)=><span key={index} className={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : line.startsWith('@@') ? 'location' : ''}>{line}{'\n'}</span>)}</pre>;
}

export function ChangeReview({preview,busy,onUndo}: {preview:ChangePreview;busy:boolean;onUndo:()=>void}) {
  return <section aria-label="Recorded write preview">
    <h3>{preview.change.path}</h3>
    <p>Recorded {preview.change.source==='checkpoint'?'checkpoint restore':'agent write'} · {preview.change.status} · {new Date(preview.change.createdAt).toLocaleString()}</p>
    <p className="muted">Chat {preview.change.chatId}</p>
    <h4>Recorded write</h4><DiffText text={preview.diff || 'No textual difference.'} />
    <h4>Undo preview</h4><DiffText text={preview.undoDiff || 'No textual difference.'} />
    {preview.reason ? <p role="status">{preview.reason}</p> : <>
      <p>Undo only this write. Pause all active project chats first. Saved or unsaved edits made later will block undo. Shell effects cannot be undone here.</p>
      <button className="button" disabled={busy || !preview.previewToken} onClick={onUndo}>{busy ? 'Undoing…' : 'Undo this change'}</button>
    </>}
  </section>;
}

function useProjectChangesData(
  projectId: string,
  revision: number,
  onSummary?: (info: { branch?: string; gitCount: number }) => void,
) {
  const [data, setData] = useState<ProjectChanges>();
  const [preview, setPreview] = useState<ChangePreview>();
  const [diff, setDiff] = useState<{ path: string; diff: string }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const sequence = useRef(0);
  const alive = useRef(true);
  const summaryRef = useRef(onSummary);
  summaryRef.current = onSummary;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      sequence.current++;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    sequence.current++;
    setPreview(undefined);
    setDiff(undefined);
    setError('');
    void request<ProjectChanges>(`/projects/${id(projectId)}/changes`, {
      signal: controller.signal,
    })
      .then(next => {
        setData(next);
        summaryRef.current?.({ branch: next.branch, gitCount: next.git.length });
      })
      .catch(e => {
        if (!controller.signal.aborted) setError(errorText(e));
      });
    return () => controller.abort();
  }, [projectId, revision, refresh]);

  async function select(kind: 'git' | 'write', value: string) {
    const current = ++sequence.current;
    setPreview(undefined);
    setDiff(undefined);
    setError('');
    try {
      if (kind === 'write') {
        const result = await request<ChangePreview>(
          `/projects/${id(projectId)}/change/${id(value)}`,
        );
        if (alive.current && current === sequence.current) setPreview(result);
      } else {
        const result = await request<{ diff: string }>(
          `/projects/${id(projectId)}/diff?path=${id(value)}`,
        );
        if (alive.current && current === sequence.current) {
          setDiff({ path: value, ...result });
        }
      }
    } catch (e) {
      if (alive.current && current === sequence.current) setError(errorText(e));
    }
  }

  async function undo() {
    if (busy || !preview?.previewToken) return;
    setBusy(true);
    setError('');
    try {
      await post(`/projects/${id(projectId)}/change/${id(preview.change.id)}/undo`, {
        expectedHash: preview.expectedHash,
        previewToken: preview.previewToken,
      });
      if (alive.current) {
        setPreview(undefined);
        setRefresh(value => value + 1);
      }
    } catch (e) {
      if (alive.current) setError(errorText(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return {
    data,
    preview,
    diff,
    error,
    busy,
    reload: () => setRefresh(value => value + 1),
    select,
    undo,
  };
}

export function DockedChangesPane({
  projectId,
  revision,
  onClose,
  onOpenModal,
  onInspectFile,
  onSummary,
}: {
  projectId: string;
  revision: number;
  onClose: () => void;
  onOpenModal: () => void;
  onInspectFile?: (path: string) => void;
  onSummary?: (info: { branch?: string; gitCount: number }) => void;
}) {
  const { data, preview, diff, error, busy, reload, select, undo } =
    useProjectChangesData(projectId, revision, onSummary);

  const staged =
    data?.git.filter(
      item => item.status.length >= 1 && item.status[0] !== ' ' && item.status[0] !== '?',
    ) ?? [];
  const unstaged =
    data?.git.filter(
      item =>
        item.status === '??' ||
        (item.status.length >= 2 && item.status[1] !== ' ') ||
        !staged.includes(item),
    ) ?? [];

  return (
    <aside className="file-panel" aria-label="Uncommitted changes">
      <div className="panel-heading">
        <span>
          <strong>Uncommitted changes</strong>
          {data && <span className="muted">{data.git.length}</span>}
        </span>
        <div className="file-panel-actions">
          <button
            type="button"
            className="icon-button"
            aria-label="Refresh changes"
            title="Refresh changes"
            disabled={busy}
            onClick={reload}
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Open full changes review"
            title="Full review modal"
            onClick={onOpenModal}
          >
            <ExternalLink size={13} />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Close changes pane"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="docked-changes-pane">
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        {data?.gitError && <p className="muted" role="status">{data.gitError}</p>}

        <section className="docked-changes-group">
          <h4>
            <span>Unstaged</span>
            <span>{unstaged.length}</span>
          </h4>
          {unstaged.length === 0 && !data?.gitError && (
            <p className="muted" style={{ fontSize: 12 }}>
              Working tree clean.
            </p>
          )}
          {unstaged.map(item => (
            <div key={`u:${item.path}`} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <button
                type="button"
                className={`docked-change-row ${diff?.path === item.path ? 'selected' : ''}`}
                disabled={busy}
                onClick={() => void select('git', item.path)}
              >
                <span className="docked-change-path" title={item.path}>
                  {item.originalPath ? `${item.originalPath} → ` : ''}
                  {item.path}
                </span>
                <span className="docked-change-status">{item.status.trim() || 'M'}</span>
              </button>
              {onInspectFile && (
                <button
                  type="button"
                  className="icon-button"
                  title={`Open ${item.path} in editor`}
                  aria-label={`Open ${item.path} in editor`}
                  onClick={() => onInspectFile(item.path)}
                >
                  <FileCode2 size={13} />
                </button>
              )}
            </div>
          ))}
        </section>

        {staged.length > 0 && (
          <section className="docked-changes-group">
            <h4>
              <span>Staged</span>
              <span>{staged.length}</span>
            </h4>
            {staged.map(item => (
              <button
                key={`s:${item.path}`}
                type="button"
                className={`docked-change-row ${diff?.path === item.path ? 'selected' : ''}`}
                disabled={busy}
                onClick={() => void select('git', item.path)}
              >
                <span className="docked-change-path" title={item.path}>
                  {item.path}
                </span>
                <span className="docked-change-status">{item.status.trim()}</span>
              </button>
            ))}
          </section>
        )}

        {(diff || preview) && (
          <section className="docked-changes-group">
            {preview ? (
              <ChangeReview preview={preview} busy={busy} onUndo={() => void undo()} />
            ) : diff ? (
              <div>
                <h4>
                  <span>{diff.path}</span>
                  <span className="muted">Git diff</span>
                </h4>
                <DiffText text={diff.diff || 'No textual diff.'} />
              </div>
            ) : null}
          </section>
        )}

        {!!data?.history.length && (
          <details className="approval-history">
            <summary>Recorded writes & undo ({data.history.length})</summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
              {data.history.slice(0, 25).map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={`docked-change-row ${preview?.change.id === item.id ? 'selected' : ''}`}
                  disabled={busy}
                  onClick={() => void select('write', item.id)}
                >
                  <span className="docked-change-path">{item.path}</span>
                  <span className="muted" style={{ fontSize: 11 }}>
                    {item.status}
                  </span>
                </button>
              ))}
            </div>
          </details>
        )}
      </div>
    </aside>
  );
}

export function ChangesPanel({projectId,revision,onClose}: {projectId:string;revision:number;onClose:()=>void}) {
  const { data, preview, diff, error, busy, reload, select, undo } =
    useProjectChangesData(projectId, revision);

  return <Modal title="Changes" titleId="changes-title" className="changes-dialog" onClose={onClose} busy={busy}>
    <button className="text-button" disabled={busy} onClick={reload}>Refresh changes</button>
    {error && <p role="alert">{error}</p>}
    <div className="changes-layout">
      <nav aria-label="Changed files">
        <h3>Current project Git changes</h3>
        <p className="muted">Includes pre-existing work, manual edits and shell effects. These files are not necessarily agent edits.</p>
        {data?.gitError && <p role="status">{data.gitError}</p>}
        {data?.git.map(item=><button className="change-file" disabled={busy} key={item.path} onClick={()=>void select('git',item.path)}><code>{item.status}</code> {item.originalPath ? `${item.originalPath} → ` : ''}{item.path}</button>)}
        {data && !data.git.length && !data.gitError && <p>No current Git changes.</p>}
        <h3>Recorded file changes</h3>
        <p className="muted">Recorded agent and checkpoint file edits, deletions and moves. Changed or uncertain files cannot be undone.</p>
        {data?.history.map(item=><button className="change-file" disabled={busy} key={item.id} onClick={()=>void select('write',item.id)}>{item.path}{item.destinationPath ? ` → ${item.destinationPath}` : ''} <small>{item.status} · {new Date(item.createdAt).toLocaleString()}</small></button>)}
        {data && !data.history.length && <p>No recorded writes.</p>}
        {data?.historyTruncated && <p role="status">Showing the latest 100 records. Older history is not displayed.</p>}
      </nav>
      <div className="changes-review">
        {preview ? <ChangeReview preview={preview} busy={busy} onUndo={()=>void undo()} /> : diff ? <section><h3>{diff.path}</h3><p>Current Git diff; attribution is unknown.</p><DiffText text={diff.diff} /></section> : <p>Select a file or recorded write to review its diff.</p>}
      </div>
    </div>
  </Modal>;
}
