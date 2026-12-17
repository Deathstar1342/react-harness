import { QueuePanel } from './QueuePanel';
import { InspectorPanel } from './InspectorPanel';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InstallHistory } from './InstallControls';
import { RecoveryPanel } from './RecoveryPanel';
import type {
  ApprovalMode,
  Chat,
  Preferences,
  Project,
  ProjectChanges,
  PublicSettings,
  RecoveryDestination,
  RecoveryEntry,
  RecoveryView,
} from '../shared/types';
import { CheckpointsPanel } from './CheckpointsPanel';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock3,
  Cpu,
  FileCode2,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  History,
  Laptop,
  Menu,
  MoreHorizontal,
  PanelLeftClose,
  Pause,
  Play,
  Plus,
  ShieldCheck,
  Sparkles,
  Square,
  SquarePen,
  Settings,
  Terminal as TerminalIcon,
  Wrench,
  X,
} from 'lucide-react';
import { errorText, formatRelativeAge, formatTime, id, post, request } from './api';
import { FilePanel } from './FilePanel';
import { ChangesPanel, DockedChangesPane } from './ChangesPanel';
import { TerminalPanel } from './TerminalPanel';
import { SkillsPanel } from './SkillsPanel';
import { ActivityDrawer, ApprovalCard, PlanPanel } from './Panels';
import { ProjectDialog, SettingsDialog } from './WorkspaceDialogs';
import { useConversation } from './useConversation';
import { useEditorLayout } from './useEditorLayout';
import {
  approvalNames,
  approvalShortNames,
  getPreferences,
  saveChatApproval,
  saveChatPatch,
} from './settings';
import {
  conversationEntries,
  isPrimaryReplyRole,
  isToolProblem,
  toolMessageLabel,
  visibleMessages,
} from './conversation';
import { Overflow, RemovalDialog } from './RemovalDialog';
import { GlassMenu } from './GlassMenu';
import { MarkdownMessage } from './MarkdownMessage';
import { TraceGroup, traceBucketsByMessage } from './TraceRows';
import logo from './assets/abyssus-logo.png';

export function Conversation({
  chatId,
  project,
  configured,
  debug,
  defaultModel,
  catalog = [],
  gitSummary,
  dockedChangesOpen = false,
  onToggleDockedChanges,
  onChange,
  onFiles,
  onInspectFile,
  onChanges,
  onFileRevision,
  onSkillsDirty,
  externalSkillsNonce,
  draft,
  setDraft,
}: {
  chatId: string;
  project: Project;
  configured: boolean;
  debug: boolean;
  defaultModel?: string;
  catalog?: string[];
  gitSummary?: { branch?: string; gitCount: number };
  dockedChangesOpen?: boolean;
  onToggleDockedChanges?: () => void;
  onChange: () => void;
  onFiles: () => void;
  onInspectFile: (path: string) => void;
  onChanges: () => void;
  onFileRevision: (revision: number) => void;
  onSkillsDirty: (dirty: boolean) => void;
  externalSkillsNonce?: number;
  draft: string;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
}) {
  const { detail, error, stream, connection, fileRevision, refresh } =
    useConversation(chatId, onChange);
  const [busy, setBusy] = useState('');
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorReport, setInspectorReport] = useState<{ id: string; nonce: number }>();
  const inspectorControl = useRef<HTMLButtonElement>(null);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [recoveryInstall, setRecoveryInstall] = useState<string>();
  const [recoveryProcess, setRecoveryProcess] = useState<string>();
  const recoveryControl = useRef<HTMLButtonElement>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const planControl = useRef<HTMLButtonElement>(null);
  const [actionError, setActionError] = useState('');
  const [rename, setRename] = useState(false);
  const [title, setTitle] = useState('');
  const [customModel, setCustomModel] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const [showLatest, setShowLatest] = useState(false);

  useEffect(() => {
    if (externalSkillsNonce) setSkillsOpen(true);
  }, [externalSkillsNonce]);

  useEffect(() => {
    onFileRevision(fileRevision);
  }, [fileRevision, onFileRevision]);

  useEffect(() => {
    if (follow.current) {
      scroller.current?.scrollTo({
        top: scroller.current.scrollHeight,
        behavior: 'smooth',
      });
    }
  }, [detail?.messages.length, detail?.approvals.length, stream]);

  const act = async (name: string, action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(name);
    setActionError('');
    try {
      await action();
      await refresh();
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setBusy('');
    }
  };

  const send = async () => {
    const submitted = draft.trim();
    if (!submitted || busy || !configured) return;
    await act('send', async () => {
      await post(`/chats/${id(chatId)}/messages`, { content: submitted });
      setDraft(current => (current.trim() === submitted ? '' : current));
      follow.current = true;
    });
  };

  const visible = useMemo(
    () => (detail ? visibleMessages(detail.messages, debug) : []),
    [detail, debug],
  );
  const traces = useMemo(
    () => (detail ? traceBucketsByMessage(visible, detail.events) : new Map()),
    [detail, visible],
  );
  const messageIndexById = useMemo(() => {
    const map = new Map<string, number>();
    visible.forEach((m, idx) => map.set(m.id, idx));
    return map;
  }, [visible]);

  if (!detail) {
    return (
      <main className="conversation">
        <div className="center-empty">
          {error ? (
            <>
              <CircleAlert size={24} />
              <h2>Could not open this chat</h2>
              <p>{error}</p>
              <button className="button" onClick={() => void refresh()}>
                Retry
              </button>
            </>
          ) : (
            <p className="muted">Opening thread…</p>
          )}
        </div>
      </main>
    );
  }

  const chat = detail.chat;
  const navigateRecovery = (destination: RecoveryDestination, entry?: RecoveryEntry) => {
    setRecoveryOpen(false);
    if (destination === 'plan') setPlanOpen(true);
    if (destination === 'terminal') {
      setTerminalOpen(true);
      setRecoveryProcess(entry?.processId);
    }
    if (destination === 'installs') setRecoveryInstall(entry?.installId);
    const target = {
      controls: 'recovery-chat-controls',
      approvals: 'recovery-approvals',
      terminal: 'command-terminal',
      installs: 'recovery-install-history',
      plan: 'chat-plan',
    }[destination];
    requestAnimationFrame(() => {
      const element = document.getElementById(target);
      element?.scrollIntoView({ block: 'nearest' });
      element?.focus();
    });
  };

  const running = chat.status === 'running';
  const pending = detail.approvals.filter(approval => approval.status === 'pending');
  const settingsLocked =
    ['running', 'awaiting_approval'].includes(chat.status) || pending.length > 0;
  const activeModel = chat.models?.agent || defaultModel || 'Agent model';
  const currentMode = chat.mode ?? 'execute';

  const steering = [...detail.events].reverse().find(event => event.type === 'steering');
  const steeringData = steering?.data as
    | { content?: string; delivered?: boolean }
    | undefined;
  const entries = conversationEntries(detail.messages, detail.events, debug);
  const trailingTraces = traces.get(visible.length) ?? [];

  const modelChoices = Array.from(
    new Set([
      ...(chat.models?.agent ? [chat.models.agent] : []),
      ...(defaultModel ? [defaultModel] : []),
      ...catalog,
    ]),
  ).slice(0, 16);

  return (
    <main className="conversation" aria-label="Agent conversation">
      <header className="chat-header">
        <div className="chat-title">
          {rename ? (
            <form
              className="rename-form"
              onSubmit={event => {
                event.preventDefault();
                void act('rename', async () => {
                  await request(`/chats/${id(chatId)}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ title: title.trim() }),
                  });
                  setRename(false);
                });
              }}
            >
              <input
                aria-label="Chat title"
                value={title}
                onChange={event => setTitle(event.target.value)}
                autoFocus
                required
                maxLength={160}
              />
              <button
                className="icon-button"
                aria-label="Save chat title"
                disabled={!!busy || !title.trim()}
              >
                <Check size={15} />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="Cancel rename"
                onClick={() => setRename(false)}
              >
                <X size={15} />
              </button>
            </form>
          ) : (
            <>
              <button
                className="title-button"
                onClick={() => {
                  setTitle(chat.title);
                  setRename(true);
                }}
                title="Rename thread"
              >
                <h1>{chat.title}</h1>
              </button>
              <span className="chat-project-pill">{project.name}</span>
            </>
          )}
        </div>

        <div className="header-actions">
          <span
            className={`connection ${connection}`}
            title={
              connection === 'connected'
                ? 'Live updates connected'
                : 'Reconnecting to live updates'
            }
          >
            <span />
            {connection === 'connected' ? 'Live' : 'Connecting'}
          </span>

          <button
            ref={planControl}
            className="text-button"
            aria-expanded={planOpen}
            aria-controls="chat-plan"
            onClick={() => setPlanOpen(open => !open)}
          >
            {detail.goal
              ? `Goal · ${detail.goal.status.replaceAll('_', ' ')} · ${detail.plan.phases.filter(phase => phase.steps.length && phase.steps.every(step => step.status === 'done' && detail.goal!.reviews.some(review => review.planStep.planId === detail.plan.id && review.planStep.planVersion === detail.plan.version && review.planStep.phaseId === phase.id && review.planStep.stepId === step.id))).length}/${detail.plan.phases.length} phases`
              : detail.plan.phases.length > 0
                ? `Plan · ${detail.plan.phases.flatMap(p => p.steps).filter(s => s.status === 'done').length}/${detail.plan.phases.flatMap(p => p.steps).length}`
                : 'Plan'}
          </button>

          <button className="icon-button" onClick={onFiles} aria-label="Toggle files" title="Files">
            <FileCode2 size={15} />
          </button>

          <button className="text-button" aria-expanded={terminalOpen} aria-controls="command-terminal" onClick={()=>setTerminalOpen(open=>!open)}>Terminal</button>

          <button
            className={`text-button ${dockedChangesOpen ? 'active' : ''}`}
            onClick={() => (onToggleDockedChanges ? onToggleDockedChanges() : onChanges())}
            title="Toggle uncommitted changes pane"
          >
            Changes
            {gitSummary && gitSummary.gitCount > 0 ? ` (${gitSummary.gitCount})` : ''}
          </button>

          <GlassMenu
            label="Workspace tools"
            side="bottom"
            align="end"
            trigger={<MoreHorizontal size={15} />}
          >
            {close => (
              <>
                <div className="glass-menu-label">Workspace & Diagnostics</div>
                <button
                  type="button"
                  role="menuitem"
                  className="glass-menu-item"
                  onClick={() => {
                    close();
                    onChanges();
                  }}
                >
                  <span className="glass-menu-item-main">
                    <GitBranch size={14} />
                    <span>Changes & undo review</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="glass-menu-item"
                  onClick={() => {
                    close();
                    setCheckpointsOpen(true);
                  }}
                >
                  <span className="glass-menu-item-main">
                    <History size={14} />
                    <span>Checkpoints</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="glass-menu-item"
                  onClick={() => {
                    close();
                    setSkillsOpen(true);
                  }}
                >
                  <span className="glass-menu-item-main">
                    <Sparkles size={14} />
                    <span>Skills</span>
                  </span>
                </button>
                <div className="glass-menu-divider" />
                <button
                  ref={inspectorControl}
                  type="button"
                  role="menuitem"
                  className="glass-menu-item"
                  onClick={() => {
                    close();
                    setInspectorOpen(open => !open);
                  }}
                >
                  <span className="glass-menu-item-main">
                    <Cpu size={14} />
                    <span>Run and usage</span>
                  </span>
                </button>
                <button
                  ref={recoveryControl}
                  type="button"
                  role="menuitem"
                  className="glass-menu-item"
                  onClick={() => {
                    close();
                    setRecoveryOpen(open => !open);
                  }}
                >
                  <span className="glass-menu-item-main">
                    <Wrench size={14} />
                    <span>Recovery</span>
                  </span>
                </button>
              </>
            )}
          </GlassMenu>
        </div>
      </header>

      {checkpointsOpen && (
        <CheckpointsPanel
          key={chatId}
          projectId={project.id}
          chatId={chatId}
          revision={fileRevision}
          onClose={() => setCheckpointsOpen(false)}
        />
      )}
      {inspectorOpen && (
        <InspectorPanel
          detail={detail}
          connected={connection === 'connected'}
          onClose={() => {
            setInspectorOpen(false);
            inspectorControl.current?.focus();
          }}
          onNavigate={link => {
            if (link.kind === 'files' && link.path) onInspectFile(link.path);
            else if (link.kind === 'plan') navigateRecovery('plan');
            else if (
              link.kind === 'tests' &&
              detail.tests.some(report => report.id === link.id)
            ) {
              setInspectorReport({ id: link.id, nonce: Date.now() });
              setInspectorOpen(false);
            }
          }}
        />
      )}
      {recoveryOpen && (
        <RecoveryPanel
          detail={detail}
          connected={connection === 'connected'}
          onClose={() => {
            setRecoveryOpen(false);
            recoveryControl.current?.focus();
          }}
          onNavigate={navigateRecovery}
          onResume={precondition =>
            void act('resume', () =>
              post(`/chats/${id(chatId)}/control`, { action: 'resume', precondition }),
            )
          }
          resumePending={!!busy || !configured}
        />
      )}
      {planOpen && (
        <section
          id="chat-plan"
          className="chat-plan"
          aria-label="Current plan"
          tabIndex={-1}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              setPlanOpen(false);
              planControl.current?.focus();
            }
          }}
        >
          <div className="plan-toolbar">
            <span>{currentMode === 'plan' ? 'Planning only' : 'Execution enabled'}</span>
            {currentMode === 'plan' && (
              <button
                className="button primary small"
                disabled={
                  !!busy ||
                  !configured ||
                  !detail.plan.id ||
                  !detail.plan.phases.some(p => p.steps.length)
                }
                onClick={() =>
                  void act('build', () =>
                    post(`/chats/${id(chatId)}/start-building`, {
                      planId: detail.plan.id,
                      planVersion: detail.plan.version,
                      modeVersion: chat.modeVersion,
                    }),
                  )
                }
              >
                Start building
              </button>
            )}
            <button
              className="icon-button"
              aria-label="Close plan"
              onClick={() => {
                setPlanOpen(false);
                planControl.current?.focus();
              }}
            >
              <X size={15} />
            </button>
          </div>
          <PlanPanel
            plan={detail.plan}
            events={detail.events}
            goal={detail.goal}
            chatId={chatId}
            refresh={refresh}
          />
        </section>
      )}

      <div
        className="conversation-scroll"
        ref={scroller}
        onScroll={() => {
          const node = scroller.current;
          if (!node) return;
          follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 90;
          setShowLatest(!follow.current);
        }}
      >
        <div className="conversation-content">
          {entries.length === 0 && trailingTraces.length === 0 ? (
            <div className="welcome">
              <span className="welcome-mark">
                <img className="product-logo" src={logo} alt="abysSUS logo" />
              </span>
              <h2>What should we build?</h2>
              <p>
                Ask questions, explore files, edit code, run tests, or delegate parallel subagents in{' '}
                <strong>{project.name}</strong>.
              </p>
              <div className="starter-actions">
                <button
                  type="button"
                  onClick={() => {
                    setDraft('Explore this repository and summarize its architecture.');
                    composer.current?.focus();
                  }}
                >
                  Explore codebase <span>↗</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDraft('/plan ');
                    composer.current?.focus();
                  }}
                >
                  Draft a plan <span>↗</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDraft('Run the test suite and fix any issues you find.');
                    composer.current?.focus();
                  }}
                >
                  Run & fix tests <span>↗</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="messages">
              {entries.map(entry => {
                if (entry.kind === 'failure') {
                  return (
                    <div key={`event-${entry.id}`} className="inline-error">
                      <strong>Recorded problem</strong>{' '}
                      <time dateTime={entry.createdAt}>{formatTime(entry.createdAt)}</time>
                      <p>{entry.message}</p>
                    </div>
                  );
                }

                const message = entry.message;
                const msgIndex = messageIndexById.get(message.id);
                const preTraces = msgIndex !== undefined ? traces.get(msgIndex) ?? [] : [];

                return (
                  <div key={message.id}>
                    {!debug && preTraces.length > 0 && <TraceGroup items={preTraces} />}
                    {message.role === 'tool' ? (
                      <details
                        className={`tool-message ${isToolProblem(message) ? 'inline-error' : ''}`}
                        open={isToolProblem(message)}
                      >
                        <summary>
                          {toolMessageLabel(message)}{' '}
                          <span>{formatTime(message.createdAt)}</span>
                        </summary>
                        <pre>{message.content}</pre>
                      </details>
                    ) : message.role === 'user' ? (
                      <article className="message user">
                        <div className="message-body">
                          <div className="message-content">{message.content}</div>
                        </div>
                      </article>
                    ) : isPrimaryReplyRole(message.role) ? (
                      <article className={`message ${message.role}`}>
                        <div className="message-body">
                          <MarkdownMessage
                            content={message.content}
                            onInspectFile={onInspectFile}
                          />
                        </div>
                      </article>
                    ) : (
                      <article className={`message ${message.role}`}>
                        <div className="message-body">
                          <div className="message-meta">
                            <strong>
                              {message.role.charAt(0).toUpperCase() + message.role.slice(1)}
                            </strong>
                            <time dateTime={message.createdAt}>
                              {formatTime(message.createdAt)}
                            </time>
                          </div>
                          <div className="message-content">{message.content}</div>
                        </div>
                      </article>
                    )}
                  </div>
                );
              })}

              {!debug && trailingTraces.length > 0 && <TraceGroup items={trailingTraces} />}

              {running && stream && (
                <article className="message agent streaming">
                  <div className="message-body">
                    <MarkdownMessage content={stream} onInspectFile={onInspectFile} />
                  </div>
                </article>
              )}
            </div>
          )}

          <div id="recovery-approvals" tabIndex={-1}>
            {pending.map(approval => (
              <ApprovalCard key={approval.id} approval={approval} refresh={refresh} />
            ))}
          </div>

          <InstallHistory
            key={detail.chat.id}
            chatId={detail.chat.id}
            selectedId={recoveryInstall}
          />

          {detail.approvals.some(approval => approval.status !== 'pending') && (
            <details className="approval-history">
              <summary>
                Previous decisions (
                {detail.approvals.filter(approval => approval.status !== 'pending').length})
              </summary>
              {detail.approvals
                .filter(approval => approval.status !== 'pending')
                .map(approval => (
                  <ApprovalCard key={approval.id} approval={approval} refresh={refresh} />
                ))}
            </details>
          )}

          {running && (
            <div className="working" role="status">
              <span className="working-dots">
                <i />
                <i />
                <i />
              </span>
              {stream ? 'A response is being prepared…' : 'Work is in progress…'}
              <span className="muted">You can steer or pause at any time.</span>
            </div>
          )}

          {chat.status === 'error' && (
            <div className="inline-error" role="alert">
              The run stopped with an error. Review the errors above, then resume when ready.
            </div>
          )}
          {chat.status === 'interrupted' && (
            <p className="state-notice">
              Interrupted. Completed actions remain saved. Resume to continue from the recorded
              state.
            </p>
          )}
          {chat.status === 'paused' && (
            <p className="state-notice">
              Paused. Your conversation and task state are saved.
            </p>
          )}
        </div>
      </div>

      <div className="composer-region">
        {showLatest && (
          <button
            className="latest-button button small"
            onClick={() => {
              follow.current = true;
              setShowLatest(false);
              scroller.current?.scrollTo({
                top: scroller.current.scrollHeight,
                behavior: 'smooth',
              });
            }}
          >
            <ArrowDown size={13} />
            Latest messages
          </button>
        )}

        {error && (
          <div className="inline-error" role="alert">
            {error}
            <button
              className="text-button"
              onClick={() => {
                void refresh();
              }}
            >
              Retry connection
            </button>
          </div>
        )}

        {actionError && (
          <div className="inline-error" role="alert">
            {actionError}
            <button className="text-button" onClick={() => setActionError('')}>
              Dismiss
            </button>
          </div>
        )}

        {steeringData && (
          <p className="steering-receipt" role="status">
            <Check size={12} />
            {steeringData.delivered
              ? 'Guidance delivered at a safe boundary'
              : 'Guidance queued for the next safe boundary'}
            {steeringData.content && (
              <span title={steeringData.content}> · {steeringData.content}</span>
            )}
          </p>
        )}

        <form
          className="composer"
          onSubmit={event => {
            event.preventDefault();
            void send();
          }}
        >
          <label className="sr-only" htmlFor="chat-message">
            {running ? 'Steer the agent' : 'Message the agent'}
          </label>
          <textarea
            id="chat-message"
            ref={composer}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            placeholder={
              running
                ? 'Steer active work with follow-up guidance…'
                : entries.length > 0
                  ? 'Ask for follow-up changes'
                  : 'Ask anything, edit files, or run commands…'
            }
            rows={2}
            onKeyDown={event => {
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void send();
              }
            }}
          />

          <div className="composer-toolbar">
            <div className="composer-controls-left">
              <GlassMenu
                label="Prompt commands and tools"
                side="top"
                align="start"
                trigger={<Plus size={15} />}
                triggerClassName="composer-plus-trigger"
              >
                {close => (
                  <>
                    <div className="glass-menu-label">Slash commands</div>
                    <button
                      type="button"
                      role="menuitem"
                      className="glass-menu-item"
                      onClick={() => {
                        close();
                        setDraft(old => `/plan ${old.replace(/^\/(plan|btw|goal)\s*/, '')}`);
                        composer.current?.focus();
                      }}
                    >
                      <span className="glass-menu-item-main">
                        <code>/plan</code>
                        <span>Plan before making changes</span>
                      </span>
                    </button>
                    {!detail.goal && (
                      <button
                        type="button"
                        role="menuitem"
                        className="glass-menu-item"
                        onClick={() => {
                          close();
                          setDraft(old => `/goal ${old.replace(/^\/(plan|btw|goal)\s*/, '')}`);
                          composer.current?.focus();
                        }}
                      >
                        <span className="glass-menu-item-main">
                          <code>/goal</code>
                          <span>Set durable acceptance criteria</span>
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className="glass-menu-item"
                      onClick={() => {
                        close();
                        setDraft(old => `/btw ${old.replace(/^\/(plan|btw|goal)\s*/, '')}`);
                        composer.current?.focus();
                      }}
                    >
                      <span className="glass-menu-item-main">
                        <code>/btw</code>
                        <span>Side question without altering plan</span>
                      </span>
                    </button>
                    <div className="glass-menu-divider" />
                    <button
                      type="button"
                      role="menuitem"
                      className="glass-menu-item"
                      onClick={() => {
                        close();
                        setSkillsOpen(true);
                      }}
                    >
                      <span className="glass-menu-item-main">
                        <Sparkles size={14} />
                        <span>Invoke or edit skills…</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="glass-menu-item"
                      onClick={() => {
                        close();
                        setCheckpointsOpen(true);
                      }}
                    >
                      <span className="glass-menu-item-main">
                        <History size={14} />
                        <span>Project checkpoints…</span>
                      </span>
                    </button>
                  </>
                )}
              </GlassMenu>

              <GlassMenu
                label="Select chat model"
                side="top"
                align="start"
                disabled={settingsLocked || !!busy}
                trigger={
                  <>
                    <span>{activeModel}</span>
                    <ChevronDown size={12} />
                  </>
                }
              >
                {close => (
                  <>
                    <div className="glass-menu-label">Thread model</div>
                    {modelChoices.map(model => (
                      <button
                        key={model}
                        type="button"
                        role="menuitem"
                        className={`glass-menu-item ${model === activeModel ? 'selected' : ''}`}
                        onClick={() => {
                          close();
                          void act('model', () =>
                            saveChatPatch(chatId, {
                              models: {
                                agent: model,
                                subagent: chat.models?.subagent || model,
                              },
                            }),
                          );
                        }}
                      >
                        <span className="glass-menu-item-main">
                          <Cpu size={13} />
                          <span>{model}</span>
                        </span>
                        {model === activeModel && <Check size={13} />}
                      </button>
                    ))}
                    <div className="glass-menu-divider" />
                    <div style={{ padding: '4px 6px', display: 'flex', gap: 6 }}>
                      <input
                        aria-label="Custom model ID"
                        value={customModel}
                        onChange={e => setCustomModel(e.target.value)}
                        placeholder="Custom model ID…"
                        style={{
                          flex: 1,
                          padding: '5px 8px',
                          borderRadius: 7,
                          border: '1px solid rgba(255,255,255,0.12)',
                          background: 'rgba(0,0,0,0.35)',
                          color: '#fff',
                          fontSize: 12,
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && customModel.trim()) {
                            e.preventDefault();
                            const chosen = customModel.trim();
                            setCustomModel('');
                            close();
                            void act('model', () =>
                              saveChatPatch(chatId, {
                                models: {
                                  agent: chosen,
                                  subagent: chat.models?.subagent || chosen,
                                },
                              }),
                            );
                          }
                        }}
                      />
                    </div>
                  </>
                )}
              </GlassMenu>

              <GlassMenu
                label="Execution mode"
                side="top"
                align="start"
                disabled={settingsLocked || !!busy}
                trigger={
                  <>
                    <span>{currentMode === 'plan' ? 'Plan' : 'Code'}</span>
                    <ChevronDown size={12} />
                  </>
                }
              >
                {close => (
                  <>
                    <div className="glass-menu-label">Agent mode</div>
                    <button
                      type="button"
                      role="menuitem"
                      className={`glass-menu-item ${currentMode === 'execute' ? 'selected' : ''}`}
                      onClick={() => {
                        close();
                        if (currentMode !== 'execute') {
                          void act('mode', () => saveChatPatch(chatId, { mode: 'execute' }));
                        }
                      }}
                    >
                      <span className="glass-menu-item-main">
                        <span>
                          <div>Code</div>
                          <div className="glass-menu-item-sub">
                            Read, edit files, run commands & spawn subagents
                          </div>
                        </span>
                      </span>
                      {currentMode === 'execute' && <Check size={13} />}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={`glass-menu-item ${currentMode === 'plan' ? 'selected' : ''}`}
                      onClick={() => {
                        close();
                        if (currentMode !== 'plan') {
                          void act('mode', () => saveChatPatch(chatId, { mode: 'plan' }));
                        }
                      }}
                    >
                      <span className="glass-menu-item-main">
                        <span>
                          <div>Plan</div>
                          <div className="glass-menu-item-sub">
                            Read-only exploration & structured planning
                          </div>
                        </span>
                      </span>
                      {currentMode === 'plan' && <Check size={13} />}
                    </button>
                  </>
                )}
              </GlassMenu>
            </div>

            <div className="composer-actions-right">
              {running && !draft.trim() ? (
                <button
                  type="button"
                  className="send-button stop-button"
                  aria-label="Stop active run"
                  disabled={!!busy}
                  onClick={() =>
                    void act('interrupt', () =>
                      post(`/chats/${id(chatId)}/control`, { action: 'interrupt' }),
                    )
                  }
                >
                  <Square size={12} />
                </button>
              ) : (
                <button
                  className="send-button"
                  type="submit"
                  aria-label={running ? 'Send guidance' : 'Send message'}
                  disabled={!draft.trim() || !!busy || !configured}
                >
                  <ArrowUp size={17} />
                </button>
              )}
            </div>
          </div>
        </form>

        <div className="conversation-controls" id="recovery-chat-controls" tabIndex={-1}>
          <div className="composer-footer-left">
            <span className="footer-chip" title={project.path}>
              <Laptop size={12} />
              <span>Local</span>
            </span>

            <GlassMenu
              label="Approval permissions"
              side="top"
              align="start"
              disabled={settingsLocked || !!busy}
              trigger={
                <>
                  <ShieldCheck size={12} />
                  <span>{approvalShortNames[chat.approvalMode]}</span>
                  <ChevronDown size={11} />
                </>
              }
            >
              {close => (
                <>
                  <div className="glass-menu-label">Thread permissions</div>
                  {(Object.keys(approvalNames) as ApprovalMode[]).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      role="menuitem"
                      className={`glass-menu-item ${chat.approvalMode === mode ? 'selected' : ''}`}
                      onClick={() => {
                        close();
                        if (chat.approvalMode !== mode) {
                          void act('approval', () => saveChatApproval(chatId, mode));
                        }
                      }}
                    >
                      <span className="glass-menu-item-main">
                        <span>{approvalNames[mode]}</span>
                      </span>
                      {chat.approvalMode === mode && <Check size={13} />}
                    </button>
                  ))}
                </>
              )}
            </GlassMenu>

            <div className="run-controls">
              {chat.status !== 'idle' && (
                <>
                  <span className={`status-dot ${chat.status}`} />
                  <span className="run-status">{chat.status.replaceAll('_', ' ')}</span>
                </>
              )}
              {['running', 'awaiting_approval'].includes(chat.status) && (
                <button
                  className="text-button"
                  disabled={!!busy}
                  onClick={() =>
                    void act('pause', () =>
                      post(`/chats/${id(chatId)}/control`, { action: 'pause' }),
                    )
                  }
                >
                  <Pause size={12} />
                  Pause
                </button>
              )}
              {['paused', 'interrupted', 'error'].includes(chat.status) && (
                <button
                  className="text-button"
                  disabled={!!busy || !configured}
                  onClick={() =>
                    void act('resume', async () => {
                      const recovery = await request<RecoveryView>(
                        `/chats/${id(chatId)}/recovery`,
                      );
                      if (recovery.continuation) {
                        setRecoveryOpen(true);
                        requestAnimationFrame(() => {
                          const element = document.getElementById('chat-recovery');
                          element?.scrollIntoView({ block: 'nearest' });
                          element?.focus();
                        });
                        return;
                      }
                      await post(`/chats/${id(chatId)}/control`, { action: 'resume' });
                    })
                  }
                >
                  <Play size={12} />
                  Resume
                </button>
              )}
              {['running', 'awaiting_approval'].includes(chat.status) && (
                <button
                  className="text-button interrupt"
                  disabled={!!busy}
                  onClick={() =>
                    void act('interrupt', () =>
                      post(`/chats/${id(chatId)}/control`, { action: 'interrupt' }),
                    )
                  }
                >
                  <Square size={10} />
                  Interrupt
                </button>
              )}
            </div>
          </div>

          <div className="composer-footer-right">
            <button
              type="button"
              className="text-button"
              onClick={() => (onToggleDockedChanges ? onToggleDockedChanges() : onChanges())}
              title="Inspect uncommitted Git changes"
            >
              <GitBranch size={12} />
              <span>{gitSummary?.branch || 'HEAD'}</span>
              {gitSummary && gitSummary.gitCount > 0 && (
                <span className="muted">· {gitSummary.gitCount}</span>
              )}
            </button>
          </div>
        </div>
      </div>

      {terminalOpen && <TerminalPanel detail={detail} connected={connection === 'connected'} selectedProcessId={recoveryProcess} onClose={()=>setTerminalOpen(false)} />}
      {skillsOpen && (
        <SkillsPanel
          chatId={chatId}
          projectId={project.id}
          planOnly={detail.chat.mode === 'plan'}
          onClose={() => setSkillsOpen(false)}
          onChange={() => void refresh()}
          onDirty={onSkillsDirty}
        />
      )}
      <ActivityDrawer selectedReportId={inspectorReport} events={detail.events} tests={detail.tests} debug={debug} />
    </main>
  );
}

export function App() {
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [catalog, setCatalog] = useState<string[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [chats, setChats] = useState<Chat[]>([]);
  const [chatsByProject, setChatsByProject] = useState<Record<string, Chat[]>>({});
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [chatId, setChatId] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [queueOpen, setQueueOpen] = useState(false);
  const [skillsTriggerNonce, setSkillsTriggerNonce] = useState(0);
  const [showProject, setShowProject] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [files, setFiles] = useState(false);
  const [dockedChanges, setDockedChanges] = useState(false);
  const [gitSummary, setGitSummary] = useState<{ branch?: string; gitCount: number }>();
  const [inspectFile, setInspectFile] = useState<{
    projectId: string;
    path: string;
    nonce: number;
  }>();
  const [changes, setChanges] = useState(false);
  const editorLayout = useEditorLayout();
  const [dirty, setDirty] = useState(false);
  const dirtySources = useRef({ file: false, skills: false });
  const updateDirty = useCallback((source: 'file' | 'skills', value: boolean) => {
    dirtySources.current[source] = value;
    const combined = dirtySources.current.file || dirtySources.current.skills;
    setDirty(combined);
  }, []);
  const fileDirty = useCallback((value: boolean) => updateDirty('file', value), [updateDirty]);
  const skillsDirty = useCallback(
    (value: boolean) => updateDirty('skills', value),
    [updateDirty],
  );
  const [fileRevision, setFileRevision] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<{ project: Project; chat?: Chat }>();
  const project = projects.find(item => item.id === projectId);
  const mounted = useRef(true);
  const projectRef = useRef(projectId);
  projectRef.current = projectId;

  const refreshChats = useCallback(async () => {
    if (!projectId) return;
    try {
      const next = await request<Chat[]>(`/projects/${id(projectId)}/chats`);
      if (mounted.current) {
        setChatsByProject(old => ({ ...old, [projectId]: next }));
        if (projectRef.current === projectId) setChats(next);
      }
    } catch (e) {
      if (mounted.current && projectRef.current === projectId) setError(errorText(e));
    }
  }, [projectId]);

  const initialize = useCallback(async () => {
    setLoading(true);
    setError('');
    const [config, list, prefs, modelsResp] = await Promise.allSettled([
      request<PublicSettings>('/settings'),
      request<Project[]>('/projects'),
      getPreferences(),
      request<{ models: string[] }>('/models'),
    ]);
    if (!mounted.current) return;
    if (config.status === 'fulfilled') setSettings(config.value);
    else setError(errorText(config.reason));
    if (prefs.status === 'fulfilled') setPreferences(prefs.value);
    else setError(errorText(prefs.reason));
    if (modelsResp.status === 'fulfilled') setCatalog(modelsResp.value.models);
    if (list.status === 'fulfilled') {
      setProjects(list.value);
      setProjectId(current => current || list.value[0]?.id || '');
      void Promise.allSettled(
        list.value.slice(0, 12).map(async item => {
          const itemChats = await request<Chat[]>(`/projects/${id(item.id)}/chats`);
          return [item.id, itemChats] as const;
        }),
      ).then(results => {
        if (!mounted.current) return;
        const nextMap: Record<string, Chat[]> = {};
        for (const res of results) {
          if (res.status === 'fulfilled') nextMap[res.value[0]] = res.value[1];
        }
        setChatsByProject(old => ({ ...old, ...nextMap }));
      });
    } else setError(errorText(list.reason));
    setLoading(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void initialize();
    return () => {
      mounted.current = false;
    };
  }, [initialize]);

  useEffect(() => {
    setChats([]);
    setChatId('');
    setGitSummary(undefined);
    if (!projectId) return;
    let active = true;
    void request<Chat[]>(`/projects/${id(projectId)}/chats`)
      .then(next => {
        if (active) {
          setChats(next);
          setChatsByProject(old => ({ ...old, [projectId]: next }));
          setChatId(current =>
            current && next.some(c => c.id === current) ? current : (next[0]?.id ?? ''),
          );
        }
      })
      .catch(e => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    let active = true;
    void request<ProjectChanges>(`/projects/${id(projectId)}/changes`)
      .then(info => {
        if (active) setGitSummary({ branch: info.branch, gitCount: info.git.length });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [projectId, fileRevision]);

  const newChat = async (targetProject?: Project) => {
    const chosen = targetProject ?? project;
    if (!chosen || creating) return;
    if (dirtySources.current.skills) {
      setError('Save or discard skill edits before creating another chat.');
      return;
    }
    if (dirty && chosen.id !== projectId) {
      setError('Save or discard your file edits before switching projects.');
      setFiles(true);
      return;
    }
    setCreating(true);
    setError('');
    try {
      if (chosen.id !== projectId) setProjectId(chosen.id);
      const chat = await post<Chat>(`/projects/${id(chosen.id)}/chats`, {});
      if (mounted.current) {
        setChatsByProject(old => ({
          ...old,
          [chosen.id]: [chat, ...(old[chosen.id] ?? []).filter(c => c.id !== chat.id)],
        }));
        if (projectRef.current === chosen.id || chosen.id === projectId) {
          setChats(old => [chat, ...old.filter(c => c.id !== chat.id)]);
        }
        setChatId(chat.id);
        setCollapsedProjects(old => ({ ...old, [chosen.id]: false }));
        setSidebar(false);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setCreating(false);
    }
  };

  const chooseProject = (next: string, preferredChatId?: string) => {
    if (dirty && next !== projectId) {
      setError('Save or discard your file edits before switching projects.');
      setFiles(true);
      return;
    }
    if (next !== projectId) {
      setProjectId(next);
      setFiles(false);
      setDockedChanges(false);
    }
    if (preferredChatId) setChatId(preferredChatId);
    setSidebar(false);
  };

  const updateFileRevision = useCallback((_revision: number) => {
    setFileRevision(old => old + 1);
  }, []);

  const toggleFilesPane = useCallback(() => {
    setFiles(old => {
      const next = !old;
      if (next) setDockedChanges(false);
      return next;
    });
  }, []);

  const toggleDockedChangesPane = useCallback(() => {
    setDockedChanges(old => {
      const next = !old;
      if (next) setFiles(false);
      return next;
    });
  }, []);

  return (
    <div
      className={`app-shell ${sidebar ? 'sidebar-open' : ''} ${files || dockedChanges ? 'files-open' : ''}`}
    >
      <button
        className="mobile-menu icon-button"
        aria-label="Open navigation"
        onClick={() => setSidebar(true)}
      >
        <Menu size={20} />
      </button>
      {sidebar && (
        <button
          className="sidebar-backdrop"
          aria-label="Close navigation"
          onClick={() => setSidebar(false)}
        />
      )}

      <aside className="sidebar" aria-label="Projects and chats">
        <div className="brand">
          <span className="brand-mark">
            <img className="product-logo" src={logo} alt="" />
          </span>
          <span>
            abysSUS<span className="brand-period">.</span>
          </span>
          <button
            className="icon-button close-sidebar"
            aria-label="Close navigation"
            onClick={() => setSidebar(false)}
          >
            <PanelLeftClose size={17} />
          </button>
        </div>

        <div className="sidebar-top-nav">
          <button
            className="navigation-row"
            onClick={() => (project ? void newChat() : setShowProject(true))}
            disabled={creating}
          >
            <SquarePen size={15} />
            <span>{creating ? 'Creating thread…' : 'New thread'}</span>
          </button>
          <button
            className="navigation-row"
            disabled={!project}
            onClick={() => setQueueOpen(true)}
          >
            <Clock3 size={15} />
            <span>Automations</span>
          </button>
          <button
            className="navigation-row"
            disabled={!project || !chatId}
            onClick={() => setSkillsTriggerNonce(old => old + 1)}
          >
            <Sparkles size={15} />
            <span>Skills</span>
          </button>
        </div>

        <div className="sidebar-section-header">
          <span>Projects</span>
          <div className="sidebar-section-actions">
            <button
              type="button"
              className="icon-button"
              aria-label="Add project"
              title="Add project"
              onClick={() => setShowProject(true)}
            >
              <FolderPlus size={14} />
            </button>
          </div>
        </div>

        {project?.removalError && (
          <button
            className="navigation-row danger-text"
            onClick={() => setRemoving({ project })}
          >
            Review incomplete removal
          </button>
        )}

        <nav className="project-tree" aria-label="Conversations">
          {projects.map(item => {
            const isSelectedProject = item.id === projectId;
            const isCollapsed = collapsedProjects[item.id] ?? false;
            const itemChats = isSelectedProject
              ? chats
              : (chatsByProject[item.id] ?? []);

            return (
              <div
                key={item.id}
                className={`project-group ${isSelectedProject ? 'active-project' : ''}`}
              >
                <div className="project-navigation-row">
                  <button
                    type="button"
                    className="project-folder-btn"
                    onClick={() => {
                      if (isSelectedProject) {
                        setCollapsedProjects(old => ({
                          ...old,
                          [item.id]: !isCollapsed,
                        }));
                      } else {
                        setCollapsedProjects(old => ({ ...old, [item.id]: false }));
                        chooseProject(item.id);
                      }
                    }}
                  >
                    {isCollapsed ? (
                      <ChevronRight size={13} className="muted" />
                    ) : (
                      <ChevronDown size={13} className="muted" />
                    )}
                    {isSelectedProject && !isCollapsed ? (
                      <FolderOpen size={14} />
                    ) : (
                      <Folder size={14} />
                    )}
                    <span>{item.name}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-button overflow-trigger"
                    aria-label={`New thread in ${item.name}`}
                    title={`New thread in ${item.name}`}
                    disabled={creating}
                    onClick={() => void newChat(item)}
                  >
                    <Plus size={13} />
                  </button>
                  <Overflow
                    label={`Project ${item.name}`}
                    onRemove={() => setRemoving({ project: item })}
                  />
                </div>

                {!isCollapsed && (
                  <div className="project-threads">
                    {itemChats.map(chat => {
                      const active = isSelectedProject && chat.id === chatId;
                      return (
                        <div
                          key={chat.id}
                          className={`chat-navigation-row ${active ? 'selected' : ''}`}
                        >
                          <button
                            className={`chat-item ${active ? 'active' : ''}`}
                            onClick={() => {
                              if (
                                (chat.id !== chatId || !isSelectedProject) &&
                                dirtySources.current.skills
                              ) {
                                setError(
                                  'Save or discard skill edits before switching chats.',
                                );
                                return;
                              }
                              chooseProject(item.id, chat.id);
                            }}
                            aria-current={active ? 'page' : undefined}
                          >
                            {chat.status !== 'idle' && (
                              <span
                                className={`status-dot ${chat.status}`}
                                aria-label={chat.status.replaceAll('_', ' ')}
                              />
                            )}
                            <span className="chat-item-title">{chat.title}</span>
                            <span className="chat-item-age">
                              {formatRelativeAge(chat.updatedAt || chat.createdAt)}
                            </span>
                          </button>
                          <Overflow
                            label={`Chat ${chat.title}`}
                            onRemove={() => setRemoving({ project: item, chat })}
                          />
                        </div>
                      );
                    })}
                    {isSelectedProject && itemChats.length === 0 && (
                      <p className="sidebar-hint">No threads yet.</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {projects.length === 0 && (
            <p className="sidebar-hint">Add a project folder to start coding.</p>
          )}
        </nav>

        <div className="sidebar-bottom">
          <button
            className="navigation-row settings-trigger-row"
            onClick={() => setShowSettings(true)}
          >
            <Settings size={15} />
            <span>Settings</span>
            <span className="settings-status-pill">
              <span
                className={`status-dot ${settings?.configured ? 'passed' : 'paused'}`}
              />
              {settings?.configured ? 'Ready' : 'Setup'}
            </span>
          </button>
        </div>
      </aside>

      <div className="main-area">
        {(!settings?.configured || error) && (
          <div
            className={`backend-banner ${error ? 'has-error' : ''}`}
            role={error ? 'alert' : 'status'}
          >
            <CircleAlert size={15} />
            <span>
              {error ||
                (loading
                  ? 'Connecting to the backend…'
                  : 'Connect your provider to start chatting. Configure your API endpoint and key in Settings.')}
            </span>
            {!settings?.configured && !loading && (
              <button className="text-button" onClick={() => setShowSettings(true)}>
                Open Settings
              </button>
            )}
            <button className="text-button" onClick={() => void initialize()}>
              Retry
            </button>
            {error && (
              <button
                className="icon-button"
                aria-label="Dismiss error"
                onClick={() => setError('')}
              >
                <X size={14} />
              </button>
            )}
          </div>
        )}

        <div
          ref={editorLayout.workspaceRef}
          className={`workspace-main ${files && editorLayout.expanded ? 'editor-expanded' : ''} ${editorLayout.resizing ? 'editor-resizing' : ''}`}
          style={editorLayout.style}
        >
          {chatId && project ? (
            <Conversation
              key={chatId}
              draft={drafts[chatId] ?? ''}
              setDraft={value =>
                setDrafts(current => ({
                  ...current,
                  [chatId]:
                    typeof value === 'function'
                      ? value(current[chatId] ?? '')
                      : value,
                }))
              }
              chatId={chatId}
              project={project}
              configured={!!settings?.configured}
              debug={preferences?.debugMode ?? false}
              defaultModel={settings?.models.agent}
              catalog={catalog}
              gitSummary={gitSummary}
              dockedChangesOpen={dockedChanges}
              onToggleDockedChanges={toggleDockedChangesPane}
              onChange={() => void refreshChats()}
              onInspectFile={path => {
                setInspectFile({ projectId: project.id, path, nonce: Date.now() });
                setDockedChanges(false);
                setFiles(true);
              }}
              onFiles={toggleFilesPane}
              onChanges={() => setChanges(true)}
              onFileRevision={updateFileRevision}
              onSkillsDirty={skillsDirty}
              externalSkillsNonce={skillsTriggerNonce}
            />
          ) : (
            <main className="conversation">
              <header className="chat-header">
                <div className="chat-title">
                  <h1>{project?.name ?? 'Welcome to abysSUS'}</h1>
                </div>
                {project && (
                  <div className="header-actions">
                    <button
                      className="icon-button"
                      aria-label="Toggle files"
                      title="Files"
                      onClick={toggleFilesPane}
                    >
                      <FileCode2 size={15} />
                    </button>
                    <button
                      className="text-button"
                      disabled
                      title="Select a chat to view command evidence"
                    >
                      <TerminalIcon size={13} /> Terminal
                    </button>
                    <button className="text-button" onClick={toggleDockedChangesPane}>
                      Changes
                      {gitSummary && gitSummary.gitCount > 0 ? ` (${gitSummary.gitCount})` : ''}
                    </button>
                  </div>
                )}
              </header>
              <div className="center-empty">
                <span className="welcome-mark">
                  <img className="product-logo" src={logo} alt="" />
                </span>
                <h2>
                  {loading
                    ? 'Opening your workspace…'
                    : project
                      ? 'Start a new thread'
                      : 'Add your first project'}
                </h2>
                <p>
                  {project
                    ? 'Inspect code, plan architecture, edit files, run commands, and delegate subagents from one unified workspace.'
                    : 'Create a fresh Git workspace or import an existing repository.'}
                </p>
                <button
                  className="button primary"
                  disabled={loading || creating}
                  onClick={() => (project ? void newChat() : setShowProject(true))}
                >
                  <Plus size={16} />
                  {project ? 'New thread' : 'Add project'}
                </button>
              </div>
            </main>
          )}

          {project && (
            <div
              id="workspace-file-editor"
              className={`file-panel-container ${files ? 'visible' : ''}`}
            >
              <div className="editor-resize-handle" {...editorLayout.separatorProps} />
              <FilePanel
                key={project.id}
                projectId={project.id}
                requestedFile={
                  inspectFile?.projectId === project.id ? inspectFile : undefined
                }
                revision={fileRevision}
                onDirty={fileDirty}
                onClose={() => setFiles(false)}
                expanded={editorLayout.expanded}
                onToggleExpanded={editorLayout.toggleExpanded}
              />
            </div>
          )}

          {project && dockedChanges && !files && (
            <div className="right-pane-container visible">
              <div className="editor-resize-handle" {...editorLayout.separatorProps} />
              <DockedChangesPane
                key={project.id}
                projectId={project.id}
                revision={fileRevision}
                onClose={() => setDockedChanges(false)}
                onOpenModal={() => setChanges(true)}
                onSummary={setGitSummary}
                onInspectFile={path => {
                  setInspectFile({ projectId: project.id, path, nonce: Date.now() });
                  setDockedChanges(false);
                  setFiles(true);
                }}
              />
            </div>
          )}
        </div>
      </div>

      {showSettings && (
        <SettingsDialog
          chatId={chatId || undefined}
          onPreferences={setPreferences}
          onSettings={next => {
            setSettings(next);
            void request<{ models: string[] }>('/models')
              .then(r => setCatalog(r.models))
              .catch(() => {});
          }}
          onClose={() => setShowSettings(false)}
        />
      )}

      {removing && (
        <RemovalDialog
          project={
            projects.find(p => p.id === removing.project.id) ?? removing.project
          }
          chat={removing.chat}
          blocked={dirty}
          onClose={() => setRemoving(undefined)}
          onFailure={() => {
            void request<Project[]>('/projects')
              .then(setProjects)
              .catch(e => setError(errorText(e)));
          }}
          onRemoved={() => {
            const removed = removing;
            setError('');
            setRemoving(undefined);
            setDrafts(current =>
              Object.fromEntries(
                Object.entries(current).filter(([draftChatId]) =>
                  removed.chat
                    ? draftChatId !== removed.chat.id
                    : !(chatsByProject[removed.project.id] ?? chats).some(
                        chat => chat.id === draftChatId,
                      ),
                ),
              ),
            );
            if (removed.chat) {
              const prevList =
                chatsByProject[removed.project.id] ??
                (removed.project.id === projectId ? chats : []);
              const remaining = prevList.filter(chat => chat.id !== removed.chat!.id);
              setChatsByProject(old => ({ ...old, [removed.project.id]: remaining }));
              if (removed.project.id === projectId) {
                setChats(remaining);
                if (chatId === removed.chat.id) setChatId(remaining[0]?.id ?? '');
              }
            } else {
              const remaining = projects.filter(p => p.id !== removed.project.id);
              setProjects(remaining);
              setChatsByProject(old => {
                const copy = { ...old };
                delete copy[removed.project.id];
                return copy;
              });
              setProjectId(remaining[0]?.id ?? '');
              setChatId('');
              setChats([]);
              setFiles(false);
              setDockedChanges(false);
              setChanges(false);
            }
          }}
        />
      )}

      {changes && project && <ChangesPanel key={project.id} projectId={project.id} revision={fileRevision} onClose={()=>setChanges(false)} />}

      {queueOpen && project && (
        <QueuePanel
          key={project.id}
          projectId={project.id}
          onClose={() => setQueueOpen(false)}
          onChat={next => {
            setChatId(next);
            setQueueOpen(false);
            void refreshChats();
          }}
        />
      )}

      {showProject && (
        <ProjectDialog
          onClose={() => setShowProject(false)}
          onCreated={created => {
            setProjects(old => [
              ...old.filter(item => item.id !== created.id),
              created,
            ]);
            setShowProject(false);
            chooseProject(created.id);
          }}
        />
      )}
    </div>
  );
}
