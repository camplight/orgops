import { useState, type DragEvent, type ReactNode } from "react";
import {
  getFolderBreadcrumb,
  isDescendantFolder,
  SIDEBAR_GROUP_LABELS,
  type FolderTreeNode,
  type SidebarFolder,
  type SidebarGroupId,
} from "./sidebarModel";

export type SidebarChannelItem = {
  id: string;
  name: string;
  label: string;
  initials: string;
  pinned: boolean;
  unread: number;
  archived?: boolean;
  glyph: ReactNode;
};

type Props<TChannel extends { id: string }> = {
  groupOrder: SidebarGroupId[];
  collapsedGroups: Partial<Record<SidebarGroupId, boolean>>;
  onToggleGroupCollapse: (groupId: SidebarGroupId) => void;
  onReorderGroups: (draggedId: SidebarGroupId, targetId: SidebarGroupId) => void;
  onMoveGroupOffset: (groupId: SidebarGroupId, delta: -1 | 1) => void;
  activeChannelId: string | null;
  pinnedChannels: TChannel[];
  recentChannels: TChannel[];
  directChannels: TChannel[];
  standardChannels: TChannel[];
  sharedChannels: TChannel[];
  archivedChannels: TChannel[];
  showArchivedChannels: boolean;
  onToggleArchivedChannels: () => void;
  folders: SidebarFolder[];
  folderRoots: FolderTreeNode<TChannel>[];
  pinnedFolderNodes: FolderTreeNode<TChannel>[];
  channelFolderMap: Record<string, string>;
  renderChannelMeta: (channel: TChannel) => SidebarChannelItem;
  onSelectChannel: (channelId: string) => void;
  onTogglePinChannel: (channelId: string) => void;
  onCreateFolder: (name: string, parentFolderId: string | null) => Promise<void>;
  onUpdateFolder: (
    folderId: string,
    patch: { name?: string; parentFolderId?: string | null; pinned?: boolean; collapsed?: boolean },
  ) => Promise<void>;
  onDeleteFolder: (folderId: string) => Promise<void>;
  onAssignChannelToFolder: (channelId: string, folderId: string | null) => Promise<void>;
};

export function SidebarNavigation<TChannel extends { id: string }>({
  groupOrder,
  collapsedGroups,
  onToggleGroupCollapse,
  onReorderGroups,
  onMoveGroupOffset,
  activeChannelId,
  pinnedChannels,
  recentChannels,
  directChannels,
  standardChannels,
  sharedChannels,
  archivedChannels,
  showArchivedChannels,
  onToggleArchivedChannels,
  folders,
  folderRoots,
  pinnedFolderNodes,
  channelFolderMap,
  renderChannelMeta,
  onSelectChannel,
  onTogglePinChannel,
  onCreateFolder,
  onUpdateFolder,
  onDeleteFolder,
  onAssignChannelToFolder,
}: Props<TChannel>) {
  const [draggedGroup, setDraggedGroup] = useState<SidebarGroupId | null>(null);
  const [dropTargetGroup, setDropTargetGroup] = useState<SidebarGroupId | null>(null);
  const [draggedChannelId, setDraggedChannelId] = useState<string | null>(null);
  const [draggedFolderId, setDraggedFolderId] = useState<string | null>(null);
  const [dropTargetFolderId, setDropTargetFolderId] = useState<string | null>(null);

  // Inline create/rename folder states
  const [creatingParentId, setCreatingParentId] = useState<string | null | undefined>(undefined);
  const [newFolderName, setNewFolderName] = useState("");
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [folderPickerChannelId, setFolderPickerChannelId] = useState<string | null>(null);
  const [busyFolderAction, setBusyFolderAction] = useState(false);

  async function submitNewFolder() {
    const trimmed = newFolderName.trim();
    if (!trimmed || busyFolderAction) return;
    setBusyFolderAction(true);
    try {
      await onCreateFolder(trimmed, creatingParentId ?? null);
      setNewFolderName("");
      setCreatingParentId(undefined);
    } finally {
      setBusyFolderAction(false);
    }
  }

  async function submitRenameFolder(folderId: string) {
    const trimmed = renameDraft.trim();
    if (!trimmed || busyFolderAction) return;
    setBusyFolderAction(true);
    try {
      await onUpdateFolder(folderId, { name: trimmed });
      setRenamingFolderId(null);
      setRenameDraft("");
    } finally {
      setBusyFolderAction(false);
    }
  }

  function renderChannelRow(channel: TChannel, keyPrefix: string) {
    const meta = renderChannelMeta(channel);
    const assignedFolderId = channelFolderMap[channel.id] ?? null;
    const pickerOpen = folderPickerChannelId === `${keyPrefix}:${channel.id}`;
    return (
      <div
        className={[
          "channel-list-row",
          channel.id === activeChannelId ? "active" : "",
          meta.pinned ? "pinned" : "",
          meta.unread ? "unread" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        key={`${keyPrefix}:${channel.id}`}
        draggable={!meta.archived}
        onDragStart={(e: DragEvent<HTMLDivElement>) => {
          if (meta.archived) return;
          e.stopPropagation();
          setDraggedChannelId(channel.id);
          setDraggedFolderId(null);
          setDraggedGroup(null);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", `channel:${channel.id}`);
        }}
        onDragEnd={() => {
          setDraggedChannelId(null);
          setDropTargetFolderId(null);
        }}
      >
        <button
          className="channel-select-button"
          onClick={() => onSelectChannel(channel.id)}
          title={meta.label}
          type="button"
        >
          <span className="channel-rail-avatar" aria-hidden="true">
            {meta.initials}
          </span>
          {meta.glyph}
          <span className="channel-name">{meta.name}</span>
          {meta.unread ? <em>{meta.unread}</em> : null}
        </button>

        {!meta.archived && folders.length > 0 ? (
          <div className="channel-folder-picker-wrap">
            <button
              type="button"
              className={`channel-folder-button${assignedFolderId ? " assigned" : ""}`}
              aria-label="Move session to folder"
              title={
                assignedFolderId
                  ? `Folder: ${getFolderBreadcrumb(folders, assignedFolderId)} (click to change)`
                  : "Move session to folder"
              }
              onClick={(e) => {
                e.stopPropagation();
                setFolderPickerChannelId((curr) =>
                  curr === `${keyPrefix}:${channel.id}` ? null : `${keyPrefix}:${channel.id}`,
                );
              }}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.4 1.5h4.6A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            {pickerOpen ? (
              <div
                className="channel-folder-popover"
                role="menu"
                aria-label="Assign folder"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="channel-folder-popover-title">Move to folder</div>
                {folders.map((folder) => {
                  const selected = assignedFolderId === folder.id;
                  return (
                    <button
                      key={folder.id}
                      type="button"
                      className={`channel-folder-option${selected ? " selected" : ""}`}
                      onClick={() => {
                        setFolderPickerChannelId(null);
                        void onAssignChannelToFolder(channel.id, selected ? null : folder.id);
                      }}
                    >
                      <span>{getFolderBreadcrumb(folders, folder.id)}</span>
                      {selected ? <em>✓</em> : null}
                    </button>
                  );
                })}
                {assignedFolderId ? (
                  <button
                    type="button"
                    className="channel-folder-option remove"
                    onClick={() => {
                      setFolderPickerChannelId(null);
                      void onAssignChannelToFolder(channel.id, null);
                    }}
                  >
                    Remove from folder
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {!meta.archived ? (
          <button
            aria-label={meta.pinned ? "Unpin channel" : "Pin channel"}
            className="channel-pin-button"
            onClick={() => onTogglePinChannel(channel.id)}
            title={meta.pinned ? "Unpin channel" : "Pin channel"}
            type="button"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              {meta.pinned ? (
                <path
                  d="M3 3l10 10M10.2 1.8l4 4-1.6 1.6-.9 3.3-5.4-5.4 3.3-.9zM6.3 9.7l-3 3"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              ) : (
                <path
                  d="M10.2 1.8l4 4-1.6 1.6-.9 3.3-5.4-5.4 3.3-.9zM6.3 9.7l-3 3"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
            </svg>
          </button>
        ) : null}
      </div>
    );
  }

  function renderFolderNode(node: FolderTreeNode<TChannel>, scopePrefix: string, visualDepth = 0) {
    const { folder, children, channels, totalChannelCount } = node;
    const isDropTarget = dropTargetFolderId === `${scopePrefix}:${folder.id}`;
    const isRenaming = renamingFolderId === folder.id;
    const isCreatingChild = creatingParentId === folder.id;

    return (
      <div
        className={`sidebar-folder-node${isDropTarget ? " drop-target" : ""}`}
        key={`${scopePrefix}:folder:${folder.id}`}
        style={{ "--folder-depth": visualDepth } as React.CSSProperties}
      >
        <div
          className={`sidebar-folder-row${folder.pinned ? " pinned" : ""}`}
          draggable={!isRenaming}
          onDragStart={(e: DragEvent<HTMLDivElement>) => {
            e.stopPropagation();
            setDraggedFolderId(folder.id);
            setDraggedChannelId(null);
            setDraggedGroup(null);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", `folder:${folder.id}`);
          }}
          onDragOver={(e: DragEvent<HTMLDivElement>) => {
            if (!draggedChannelId && !draggedFolderId) return;
            if (draggedFolderId && isDescendantFolder(folders, folder.id, draggedFolderId)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = "move";
            setDropTargetFolderId(`${scopePrefix}:${folder.id}`);
          }}
          onDragLeave={() => {
            if (isDropTarget) setDropTargetFolderId(null);
          }}
          onDrop={(e: DragEvent<HTMLDivElement>) => {
            e.preventDefault();
            e.stopPropagation();
            setDropTargetFolderId(null);
            if (draggedChannelId) {
              const channelId = draggedChannelId;
              setDraggedChannelId(null);
              void onAssignChannelToFolder(channelId, folder.id);
              return;
            }
            if (draggedFolderId && !isDescendantFolder(folders, folder.id, draggedFolderId)) {
              const movingId = draggedFolderId;
              setDraggedFolderId(null);
              void onUpdateFolder(movingId, { parentFolderId: folder.id });
            }
          }}
          onDragEnd={() => {
            setDraggedFolderId(null);
            setDropTargetFolderId(null);
          }}
        >
          {isRenaming ? (
            <form
              className="sidebar-folder-inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submitRenameFolder(folder.id);
              }}
            >
              <input
                type="text"
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                autoFocus
                placeholder="Folder name"
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setRenamingFolderId(null);
                    setRenameDraft("");
                  }
                }}
              />
              <button type="submit" disabled={busyFolderAction || !renameDraft.trim()}>
                Save
              </button>
            </form>
          ) : (
            <>
              <button
                type="button"
                className="sidebar-folder-toggle"
                aria-expanded={!folder.collapsed}
                title={getFolderBreadcrumb(folders, folder.id)}
                onClick={() => void onUpdateFolder(folder.id, { collapsed: !folder.collapsed })}
              >
                <span className="sidebar-folder-caret" aria-hidden="true">
                  {folder.collapsed ? "▸" : "▾"}
                </span>
                <svg className="sidebar-folder-icon" viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.4 1.5h4.6A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.35"
                    strokeLinejoin="round"
                  />
                </svg>
                <span className="sidebar-folder-name">{folder.name}</span>
                {totalChannelCount > 0 ? <em>{totalChannelCount}</em> : null}
              </button>
              <div className="sidebar-folder-actions">
                <button
                  type="button"
                  className={`sidebar-folder-action-btn${folder.pinned ? " active" : ""}`}
                  title={folder.pinned ? "Unpin folder" : "Pin folder to top"}
                  aria-label={folder.pinned ? "Unpin folder" : "Pin folder"}
                  onClick={() => void onUpdateFolder(folder.id, { pinned: !folder.pinned })}
                >
                  ★
                </button>
                <button
                  type="button"
                  className="sidebar-folder-action-btn"
                  title="New subfolder"
                  aria-label="New subfolder"
                  onClick={() => {
                    setCreatingParentId(folder.id);
                    setNewFolderName("");
                    if (folder.collapsed) {
                      void onUpdateFolder(folder.id, { collapsed: false });
                    }
                  }}
                >
                  +
                </button>
                <button
                  type="button"
                  className="sidebar-folder-action-btn"
                  title="Rename folder"
                  aria-label="Rename folder"
                  onClick={() => {
                    setRenamingFolderId(folder.id);
                    setRenameDraft(folder.name);
                  }}
                >
                  ✎
                </button>
                <button
                  type="button"
                  className="sidebar-folder-action-btn danger"
                  title="Delete folder"
                  aria-label="Delete folder"
                  onClick={() => void onDeleteFolder(folder.id)}
                >
                  ×
                </button>
              </div>
            </>
          )}
        </div>

        {isCreatingChild ? (
          <form
            className="sidebar-folder-inline-form nested"
            onSubmit={(e) => {
              e.preventDefault();
              void submitNewFolder();
            }}
          >
            <input
              type="text"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={`Subfolder in ${folder.name}...`}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setCreatingParentId(undefined);
                  setNewFolderName("");
                }
              }}
            />
            <button type="submit" disabled={busyFolderAction || !newFolderName.trim()}>
              Add
            </button>
          </form>
        ) : null}

        {!folder.collapsed ? (
          <div className="sidebar-folder-children">
            {children.map((child) => renderFolderNode(child, scopePrefix, visualDepth + 1))}
            {channels.map((channel) => renderChannelRow(channel, `${scopePrefix}:f:${folder.id}`))}
            {children.length === 0 && channels.length === 0 ? (
              <div className="sidebar-folder-empty">Drop a session here or click 📁 on a session</div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const visibleGroupIds = groupOrder.filter((groupId) => {
    if (groupId === "pinned") return pinnedChannels.length > 0 || pinnedFolderNodes.length > 0;
    if (groupId === "recents") return recentChannels.length > 0;
    if (groupId === "folders") return true;
    if (groupId === "direct") return directChannels.length > 0;
    if (groupId === "channels") return standardChannels.length > 0;
    if (groupId === "shared") return sharedChannels.length > 0;
    return false;
  });

  function countForGroup(groupId: SidebarGroupId): number {
    if (groupId === "pinned") return pinnedChannels.length + pinnedFolderNodes.length;
    if (groupId === "recents") return recentChannels.length;
    if (groupId === "folders") return folders.length;
    if (groupId === "direct") return directChannels.length;
    if (groupId === "channels") return standardChannels.length;
    return sharedChannels.length;
  }

  return (
    <div className="channel-list">
      {visibleGroupIds.map((groupId, visibleIndex) => {
        const isCollapsed = Boolean(collapsedGroups[groupId]);
        const count = countForGroup(groupId);
        const isGroupDropTarget = dropTargetGroup === groupId && draggedGroup !== groupId;

        return (
          <section
            className={`channel-group${isGroupDropTarget ? " channel-group-drop-target" : ""}`}
            key={groupId}
            onDragOver={(e: DragEvent<HTMLElement>) => {
              if (draggedGroup && draggedGroup !== groupId) {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setDropTargetGroup(groupId);
              } else if (groupId === "folders" && draggedFolderId) {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
              }
            }}
            onDragLeave={() => {
              if (dropTargetGroup === groupId) setDropTargetGroup(null);
            }}
            onDrop={(e: DragEvent<HTMLElement>) => {
              if (draggedGroup && draggedGroup !== groupId) {
                e.preventDefault();
                const moving = draggedGroup;
                setDraggedGroup(null);
                setDropTargetGroup(null);
                onReorderGroups(moving, groupId);
              } else if (groupId === "folders" && draggedFolderId) {
                e.preventDefault();
                const moving = draggedFolderId;
                setDraggedFolderId(null);
                void onUpdateFolder(moving, { parentFolderId: null });
              }
            }}
          >
            <div
              className="channel-group-header"
              draggable
              onDragStart={(e: DragEvent<HTMLDivElement>) => {
                setDraggedGroup(groupId);
                setDraggedChannelId(null);
                setDraggedFolderId(null);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", `group:${groupId}`);
              }}
              onDragEnd={() => {
                setDraggedGroup(null);
                setDropTargetGroup(null);
              }}
            >
              <button
                type="button"
                className="channel-group-toggle"
                aria-expanded={!isCollapsed}
                title="Click to collapse/expand, or drag header to reorder groups"
                onClick={() => onToggleGroupCollapse(groupId)}
              >
                <span className="channel-group-drag-grip" aria-hidden="true">
                  ⋮⋮
                </span>
                <svg className="channel-group-chevron" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
                  <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="channel-group-label">{SIDEBAR_GROUP_LABELS[groupId]}</span>
                <em className="channel-group-count">{count}</em>
              </button>

              <div className="channel-group-controls">
                {groupId === "folders" ? (
                  <button
                    type="button"
                    className="channel-group-mini-btn"
                    title="New folder"
                    aria-label="New folder"
                    onClick={() => {
                      setCreatingParentId(null);
                      setNewFolderName("");
                      if (isCollapsed) onToggleGroupCollapse("folders");
                    }}
                  >
                    +
                  </button>
                ) : null}
                <button
                  type="button"
                  className="channel-group-mini-btn"
                  title="Move group up"
                  aria-label={`Move ${SIDEBAR_GROUP_LABELS[groupId]} up`}
                  disabled={visibleIndex === 0}
                  onClick={() => onMoveGroupOffset(groupId, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="channel-group-mini-btn"
                  title="Move group down"
                  aria-label={`Move ${SIDEBAR_GROUP_LABELS[groupId]} down`}
                  disabled={visibleIndex === visibleGroupIds.length - 1}
                  onClick={() => onMoveGroupOffset(groupId, 1)}
                >
                  ↓
                </button>
              </div>
            </div>

            {!isCollapsed ? (
              <div className="channel-group-items">
                {groupId === "pinned" ? (
                  <>
                    {pinnedFolderNodes.map((node) => renderFolderNode(node, "pinned", 0))}
                    {pinnedChannels.map((channel) => renderChannelRow(channel, "pinned"))}
                  </>
                ) : null}

                {groupId === "recents"
                  ? recentChannels.map((channel) => renderChannelRow(channel, "recents"))
                  : null}

                {groupId === "folders" ? (
                  <>
                    {creatingParentId === null ? (
                      <form
                        className="sidebar-folder-inline-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void submitNewFolder();
                        }}
                      >
                        <input
                          type="text"
                          value={newFolderName}
                          onChange={(e) => setNewFolderName(e.target.value)}
                          placeholder="New folder name..."
                          autoFocus
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              setCreatingParentId(undefined);
                              setNewFolderName("");
                            }
                          }}
                        />
                        <button type="submit" disabled={busyFolderAction || !newFolderName.trim()}>
                          Add
                        </button>
                      </form>
                    ) : null}
                    {folderRoots.length > 0 ? (
                      folderRoots.map((node) => renderFolderNode(node, "folders", 0))
                    ) : creatingParentId === undefined ? (
                      <button
                        type="button"
                        className="sidebar-folder-empty-cta"
                        onClick={() => {
                          setCreatingParentId(null);
                          setNewFolderName("");
                        }}
                      >
                        + Create folder
                      </button>
                    ) : null}
                  </>
                ) : null}

                {groupId === "direct"
                  ? directChannels.map((channel) => renderChannelRow(channel, "direct"))
                  : null}

                {groupId === "channels"
                  ? standardChannels.map((channel) => renderChannelRow(channel, "channels"))
                  : null}

                {groupId === "shared"
                  ? sharedChannels.map((channel) => renderChannelRow(channel, "shared"))
                  : null}
              </div>
            ) : null}
          </section>
        );
      })}

      {archivedChannels.length > 0 ? (
        <section className="channel-group">
          <div className="channel-group-header">
            <button
              type="button"
              className="channel-group-toggle"
              aria-expanded={showArchivedChannels}
              onClick={onToggleArchivedChannels}
            >
              <svg className="channel-group-chevron" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
                <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span className="channel-group-label">Archived</span>
              <em className="channel-group-count">{archivedChannels.length}</em>
            </button>
          </div>

          {showArchivedChannels ? (
            <div className="channel-group-items archived-channel-items">
              {archivedChannels.map((channel) => renderChannelRow(channel, "archived"))}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
