import { useMemo, useState } from 'react';
import {
  Plus,
  Search,
  Folder,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  Pencil,
  Trash2,
  Blocks,
  Settings,
  PanelLeftClose,
  AlertCircle,
  MessageSquare,
} from 'lucide-react';
import { clsx } from 'clsx';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import type { SessionRecord } from '../../api/types.ts';
import { describeError } from '../../api/client.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { formatRelativeTime, pathBasename } from '../../lib/format.ts';
import { Button, HelmLogo, Input, ModalDialog } from '../ui/primitives.tsx';

export function LeftSidebar({ onCloseMobile }: { readonly onCloseMobile?: () => void }) {
  const sessions = useSessionsStore(s => s.sessions);
  const activeSessionId = useSessionsStore(s => s.activeSessionId);
  const activeActivity = useSessionsStore(s => s.activity);
  const activeApprovals = useSessionsStore(s => s.approvals);
  const selectSession = useSessionsStore(s => s.selectSession);
  const createNewSession = useSessionsStore(s => s.createNewSession);
  const renameSession = useSessionsStore(s => s.renameActiveOrTargetSession);
  const deleteSession = useSessionsStore(s => s.deleteTargetSession);

  const info = useSystemStore(s => s.info);
  const mainView = useUiStore(s => s.mainView);
  const openView = useUiStore(s => s.openView);
  const toggleLeftSidebar = useUiStore(s => s.toggleLeftSidebar);
  const recentCwds = useUiStore(s => s.recentCwds);
  const rememberCwd = useUiStore(s => s.rememberCwd);

  const [query, setQuery] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [newOpen, setNewOpen] = useState(false);
  const [newCwd, setNewCwd] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newBusy, setNewBusy] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);

  const [renameTarget, setRenameTarget] = useState<SessionRecord | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const unconfigured = info !== null && !info.demo && !info.configured;

  const grouped = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = needle === ''
      ? sessions
      : sessions.filter(s =>
        (s.title ?? '').toLowerCase().includes(needle) ||
        s.cwd.toLowerCase().includes(needle) ||
        s.sessionId.toLowerCase().includes(needle),
      );
    const map = new Map<string, SessionRecord[]>();
    for (const s of filtered) {
      const list = map.get(s.cwd);
      if (list) list.push(s);
      else map.set(s.cwd, [s]);
    }
    return [...map.entries()];
  }, [sessions, query]);

  const openNewModal = () => {
    setNewCwd(prev => prev || info?.defaultWorkspace || '');
    setNewTitle('');
    setNewError(null);
    setNewOpen(true);
  };

  const handleCreate = async () => {
    setNewBusy(true);
    setNewError(null);
    try {
      const cwd = newCwd.trim();
      const title = newTitle.trim();
      const created = await createNewSession({
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
      });
      rememberCwd(created.cwd);
      openView('chat');
      setNewOpen(false);
      onCloseMobile?.();
    } catch (err) {
      setNewError(describeError(err));
    } finally {
      setNewBusy(false);
    }
  };

  const handleRename = async () => {
    if (!renameTarget || !renameValue.trim()) return;
    setRenameBusy(true);
    setActionError(null);
    try {
      await renameSession(renameTarget.sessionId, renameValue.trim());
      setRenameTarget(null);
    } catch (err) {
      setActionError(describeError(err));
    } finally {
      setRenameBusy(false);
    }
  };

  const handleDelete = async (session: SessionRecord) => {
    setActionError(null);
    try {
      await deleteSession(session.sessionId);
    } catch (err) {
      setActionError(describeError(err));
    }
  };

  return (
    <aside
      data-left-sidebar
      className="h-full w-full flex flex-col bg-[var(--hh-bg-subtle)]/75 border-r border-[var(--hh-border)] select-none"
    >
      {/* Brand Header */}
      <div className="h-12 px-3 flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          onClick={() => openView('chat')}
          className="flex items-center gap-2 text-[var(--hh-text-primary)] font-semibold text-[14.5px] tracking-tight cursor-pointer"
        >
          <HelmLogo size={20} className="text-[var(--hh-accent)]" />
          <span>HelmHarness</span>
        </button>
        <button
          type="button"
          onClick={onCloseMobile ?? toggleLeftSidebar}
          title="收起侧栏 (⌘B)"
          aria-label="收起侧栏"
          className="p-1.5 rounded-lg text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
        >
          <PanelLeftClose className="w-4 h-4" />
        </button>
      </div>

      {/* Primary New Session CTA */}
      <div className="px-3 pb-2.5 space-y-2 shrink-0">
        <Button
          variant="outline"
          size="sm"
          data-new-session-btn
          onClick={openNewModal}
          className="w-full justify-start bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-sm)]"
        >
          <Plus className="w-4 h-4 text-[var(--hh-accent)]" />
          <span>新建会话</span>
        </Button>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索会话或目录…"
            data-session-search
            className="w-full h-8 pl-8 pr-2.5 rounded-lg text-xs bg-[var(--hh-bg-surface)]/80 border border-[var(--hh-border)] text-[var(--hh-text-primary)] placeholder:text-[var(--hh-text-tertiary)] focus:outline-none focus:border-[var(--hh-border-focus)]"
          />
        </div>
      </div>

      {actionError && (
        <div role="alert" className="mx-3 mb-2 px-2.5 py-1.5 rounded-lg bg-[var(--hh-err-bg)] border border-[var(--hh-err-border)] text-[11.5px] text-[var(--hh-err)]">
          {actionError}
        </div>
      )}

      {/* Workspace-Grouped Session List */}
      <div className="flex-1 overflow-y-auto px-2 pb-3 space-y-3" data-session-list>
        {grouped.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-[var(--hh-text-tertiary)]">
            {query ? '没有匹配的会话' : '暂无会话，点击上方「新建会话」开始'}
          </div>
        ) : (
          grouped.map(([cwd, items]) => {
            const collapsed = Boolean(collapsedDirs[cwd]);
            return (
              <div key={cwd} className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => setCollapsedDirs(prev => ({ ...prev, [cwd]: !collapsed }))}
                  title={cwd}
                  className="w-full flex items-center gap-1.5 px-2 py-1 text-[11.5px] font-medium text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
                >
                  {collapsed ? <ChevronRight className="w-3 h-3 shrink-0" /> : <ChevronDown className="w-3 h-3 shrink-0" />}
                  <Folder className="w-3.5 h-3.5 text-[var(--hh-accent)]/80 shrink-0" />
                  <span className="truncate">{pathBasename(cwd)}</span>
                  <span className="ml-auto text-[10.5px] opacity-70 tabular-nums">{items.length}</span>
                </button>

                {!collapsed && (
                  <div className="space-y-0.5 pl-1">
                    {items.map(item => {
                      const selected = mainView === 'chat' && item.sessionId === activeSessionId;
                      const isRunningHere = item.sessionId === activeSessionId && activeActivity.kind === 'run';
                      const hasPendingApproval = item.sessionId === activeSessionId && activeApprovals.length > 0;
                      const title = item.title?.trim() || '未命名会话';

                      return (
                        <div
                          key={item.sessionId}
                          data-session-item={item.sessionId}
                          className={clsx(
                            'group relative flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] transition-colors duration-[var(--hh-dur-fast)]',
                            selected
                              ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
                              : 'text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] hover:text-[var(--hh-text-primary)]',
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              openView('chat');
                              void selectSession(item.sessionId);
                              onCloseMobile?.();
                            }}
                            className="flex items-center gap-2 flex-1 min-w-0 text-left cursor-pointer"
                          >
                            {hasPendingApproval ? (
                              <span className="w-2 h-2 rounded-full bg-[var(--hh-warn)] shrink-0 hh-pulse-dot" title="待审批" />
                            ) : isRunningHere ? (
                              <span className="w-2 h-2 rounded-full bg-[var(--hh-accent)] shrink-0 hh-pulse-dot" title="运行中" />
                            ) : (
                              <MessageSquare className="w-3.5 h-3.5 opacity-55 shrink-0" />
                            )}
                            <span className="truncate flex-1">{title}</span>
                            <span className="text-[10.5px] text-[var(--hh-text-tertiary)] shrink-0 tabular-nums group-hover:hidden">
                              {formatRelativeTime(item.updatedAt)}
                            </span>
                          </button>

                          <DropdownMenu.Root>
                            <DropdownMenu.Trigger asChild>
                              <button
                                type="button"
                                aria-label="会话操作"
                                data-session-menu={item.sessionId}
                                className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded hover:bg-[var(--hh-bg-muted)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer shrink-0"
                              >
                                <MoreHorizontal className="w-3.5 h-3.5" />
                              </button>
                            </DropdownMenu.Trigger>
                            <DropdownMenu.Portal>
                              <DropdownMenu.Content
                                align="end"
                                sideOffset={4}
                                className="z-50 min-w-[140px] rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] p-1 shadow-[var(--hh-shadow-md)]"
                              >
                                <DropdownMenu.Item
                                  onSelect={() => {
                                    setRenameTarget(item);
                                    setRenameValue(item.title ?? '');
                                    setActionError(null);
                                  }}
                                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer outline-none"
                                >
                                  <Pencil className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)]" />
                                  <span>重命名</span>
                                </DropdownMenu.Item>
                                <DropdownMenu.Item
                                  disabled={isRunningHere}
                                  onSelect={() => { void handleDelete(item); }}
                                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs text-[var(--hh-err)] hover:bg-[var(--hh-err-bg)] disabled:opacity-40 cursor-pointer outline-none"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>{isRunningHere ? '运行中不可删除' : '删除会话'}</span>
                                </DropdownMenu.Item>
                              </DropdownMenu.Content>
                            </DropdownMenu.Portal>
                          </DropdownMenu.Root>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Bottom Sticky Area: No-Key Alert + Extensions Hub + Settings */}
      <div className="p-2.5 border-t border-[var(--hh-border)] space-y-1 shrink-0">
        {unconfigured && (
          <button
            type="button"
            data-sidebar-no-key
            onClick={() => {
              openView('settings', 'model');
              onCloseMobile?.();
            }}
            className="w-full mb-1.5 px-2.5 py-2 rounded-lg border border-[var(--hh-warn-border)] bg-[var(--hh-warn-bg)] text-left cursor-pointer hover:opacity-95"
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--hh-warn)]">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>尚未配置模型密钥</span>
            </div>
            <div className="text-[11px] text-[var(--hh-text-secondary)] mt-0.5">
              点击前往填写 API key →
            </div>
          </button>
        )}

        <button
          type="button"
          data-nav-extensions
          onClick={() => {
            openView('extensions');
            onCloseMobile?.();
          }}
          className={clsx(
            'w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] transition-colors cursor-pointer',
            mainView === 'extensions'
              ? 'bg-[var(--hh-bg-active)] text-[var(--hh-accent)] font-medium'
              : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
          )}
        >
          <Blocks className="w-4 h-4 shrink-0" />
          <span>扩展中心</span>
        </button>

        <button
          type="button"
          data-nav-settings
          onClick={() => {
            openView('settings');
            onCloseMobile?.();
          }}
          className={clsx(
            'w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] transition-colors cursor-pointer',
            mainView === 'settings'
              ? 'bg-[var(--hh-bg-active)] text-[var(--hh-accent)] font-medium'
              : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
          )}
        >
          <Settings className="w-4 h-4 shrink-0" />
          <span>设置</span>
        </button>
      </div>

      {/* New Session Dialog */}
      <ModalDialog
        open={newOpen}
        onOpenChange={setNewOpen}
        title="新建会话"
        description="选择工作目录。留空将使用服务端默认工作区。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setNewOpen(false)}>取消</Button>
            <Button variant="primary" data-create-session-submit disabled={newBusy} onClick={() => { void handleCreate(); }}>
              {newBusy ? '创建中…' : '创建会话'}
            </Button>
          </>
        }
      >
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <label htmlFor="hh-new-cwd" className="text-xs font-medium text-[var(--hh-text-secondary)]">工作目录</label>
            <Input
              id="hh-new-cwd"
              data-new-session-cwd
              value={newCwd}
              onChange={e => setNewCwd(e.target.value)}
              placeholder={info?.defaultWorkspace || '/path/to/workspace'}
            />
            {recentCwds.length > 0 && (
              <div className="flex flex-wrap gap-1 pt-1">
                {recentCwds.slice(0, 4).map(dir => (
                  <button
                    key={dir}
                    type="button"
                    onClick={() => setNewCwd(dir)}
                    className="px-2 py-0.5 rounded-md border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] text-[11px] font-mono text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] cursor-pointer truncate max-w-[200px]"
                    title={dir}
                  >
                    {pathBasename(dir)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="space-y-1.5">
            <label htmlFor="hh-new-title" className="text-xs font-medium text-[var(--hh-text-secondary)]">标题（可选）</label>
            <Input
              id="hh-new-title"
              data-new-session-title
              value={newTitle}
              onChange={e => setNewTitle(e.target.value)}
              placeholder="例如：修复构建问题 / 论文排版修订"
              onKeyDown={e => { if (e.key === 'Enter') void handleCreate(); }}
            />
          </div>
          {newError && <div role="alert" className="text-xs text-[var(--hh-err)]">{newError}</div>}
        </div>
      </ModalDialog>

      {/* Rename Session Dialog */}
      <ModalDialog
        open={renameTarget !== null}
        onOpenChange={open => { if (!open) setRenameTarget(null); }}
        title="重命名会话"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenameTarget(null)}>取消</Button>
            <Button variant="primary" data-rename-submit disabled={renameBusy || !renameValue.trim()} onClick={() => { void handleRename(); }}>
              {renameBusy ? '保存中…' : '保存'}
            </Button>
          </>
        }
      >
        <div className="space-y-2">
          <Input
            data-rename-input
            value={renameValue}
            onChange={e => setRenameValue(e.target.value)}
            placeholder="输入新的会话标题"
            onKeyDown={e => { if (e.key === 'Enter') void handleRename(); }}
            autoFocus
          />
        </div>
      </ModalDialog>
    </aside>
  );
}
