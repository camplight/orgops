export type SidebarGroupId =
  | "pinned"
  | "recents"
  | "folders"
  | "direct"
  | "channels"
  | "shared";

export const DEFAULT_SIDEBAR_GROUP_ORDER: SidebarGroupId[] = [
  "pinned",
  "recents",
  "folders",
  "direct",
  "channels",
  "shared",
];

export const SIDEBAR_GROUP_LABELS: Record<SidebarGroupId, string> = {
  pinned: "Pinned",
  recents: "Recents",
  folders: "Folders",
  direct: "Direct messages",
  channels: "Channels",
  shared: "Shared channels",
};

export type SidebarFolder = {
  id: string;
  name: string;
  parentFolderId: string | null;
  position: number;
  pinned: boolean;
  collapsed: boolean;
};

export type SidebarPreferencesPayload = {
  folders: SidebarFolder[];
  channelFolderMap: Record<string, string>;
  groupOrder: SidebarGroupId[];
  pinnedChannelIds: string[];
  recentChannelIds: string[];
};

export type FolderTreeNode<TChannel extends { id: string }> = {
  folder: SidebarFolder;
  depth: number;
  children: FolderTreeNode<TChannel>[];
  channels: TChannel[];
  totalChannelCount: number;
};

const VALID_GROUP_SET = new Set<string>(DEFAULT_SIDEBAR_GROUP_ORDER);

export function normalizeGroupOrder(order: unknown): SidebarGroupId[] {
  const result: SidebarGroupId[] = [];
  if (Array.isArray(order)) {
    for (const item of order) {
      if (
        typeof item === "string" &&
        VALID_GROUP_SET.has(item) &&
        !result.includes(item as SidebarGroupId)
      ) {
        result.push(item as SidebarGroupId);
      }
    }
  }
  for (const id of DEFAULT_SIDEBAR_GROUP_ORDER) {
    if (!result.includes(id)) {
      result.push(id);
    }
  }
  return result;
}

export function reorderGroupList(
  order: SidebarGroupId[],
  draggedId: SidebarGroupId,
  targetId: SidebarGroupId,
): SidebarGroupId[] {
  if (draggedId === targetId) return order;
  const normalized = normalizeGroupOrder(order);
  const fromIdx = normalized.indexOf(draggedId);
  const toIdx = normalized.indexOf(targetId);
  if (fromIdx === -1 || toIdx === -1) return normalized;
  const next = [...normalized];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

export function moveGroupByOffset(
  order: SidebarGroupId[],
  groupId: SidebarGroupId,
  delta: -1 | 1,
): SidebarGroupId[] {
  const normalized = normalizeGroupOrder(order);
  const idx = normalized.indexOf(groupId);
  const nextIdx = idx + delta;
  if (idx === -1 || nextIdx < 0 || nextIdx >= normalized.length) {
    return normalized;
  }
  const next = [...normalized];
  const [moved] = next.splice(idx, 1);
  next.splice(nextIdx, 0, moved);
  return next;
}

export function isDescendantFolder(
  folders: SidebarFolder[],
  candidateParentId: string | null,
  folderId: string,
): boolean {
  if (!candidateParentId) return false;
  if (candidateParentId === folderId) return true;
  const byId = new Map(folders.map((f) => [f.id, f]));
  let cursor: string | null = candidateParentId;
  const visited = new Set<string>();
  while (cursor) {
    if (cursor === folderId) return true;
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = byId.get(cursor)?.parentFolderId ?? null;
  }
  return false;
}

export function getFolderBreadcrumb(
  folders: SidebarFolder[],
  folderId: string,
): string {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const parts: string[] = [];
  let cursor: string | null = folderId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const folder = byId.get(cursor);
    if (!folder) break;
    parts.unshift(folder.name);
    cursor = folder.parentFolderId;
  }
  return parts.join(" / ");
}

export function buildFolderTree<TChannel extends { id: string }>(
  folders: SidebarFolder[],
  channelFolderMap: Record<string, string>,
  channels: TChannel[],
  sortChannels: (items: TChannel[]) => TChannel[],
): {
  roots: FolderTreeNode<TChannel>[];
  pinnedNodes: FolderTreeNode<TChannel>[];
  nodeById: Map<string, FolderTreeNode<TChannel>>;
} {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const channelsByFolder = new Map<string, TChannel[]>();
  for (const channel of channels) {
    const folderId = channelFolderMap[channel.id];
    if (folderId && byId.has(folderId)) {
      const list = channelsByFolder.get(folderId) ?? [];
      list.push(channel);
      channelsByFolder.set(folderId, list);
    }
  }

  const childrenByParent = new Map<string | null, SidebarFolder[]>();
  for (const folder of folders) {
    const parentId =
      folder.parentFolderId &&
      folder.parentFolderId !== folder.id &&
      byId.has(folder.parentFolderId)
        ? folder.parentFolderId
        : null;
    const list = childrenByParent.get(parentId) ?? [];
    list.push(folder);
    childrenByParent.set(parentId, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort(
      (a, b) =>
        (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
        a.position - b.position ||
        a.name.localeCompare(b.name),
    );
  }

  const nodeById = new Map<string, FolderTreeNode<TChannel>>();
  const visited = new Set<string>();

  function buildNode(
    folder: SidebarFolder,
    depth: number,
  ): FolderTreeNode<TChannel> {
    visited.add(folder.id);
    const directChannels = sortChannels(channelsByFolder.get(folder.id) ?? []);
    const childFolders = (childrenByParent.get(folder.id) ?? []).filter(
      (child) => !visited.has(child.id),
    );
    const children = childFolders.map((child) => buildNode(child, depth + 1));
    const totalChannelCount =
      directChannels.length +
      children.reduce((acc, child) => acc + child.totalChannelCount, 0);
    const node: FolderTreeNode<TChannel> = {
      folder,
      depth,
      children,
      channels: directChannels,
      totalChannelCount,
    };
    nodeById.set(folder.id, node);
    return node;
  }

  const rootFolders = childrenByParent.get(null) ?? [];
  const roots = rootFolders
    .filter((f) => !visited.has(f.id))
    .map((f) => buildNode(f, 0));

  // Include any orphaned folders defensively
  for (const folder of folders) {
    if (!visited.has(folder.id)) {
      roots.push(buildNode(folder, 0));
    }
  }

  const pinnedNodes = folders
    .filter((f) => f.pinned)
    .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
    .map((f) => nodeById.get(f.id))
    .filter((node): node is FolderTreeNode<TChannel> => Boolean(node));

  return { roots, pinnedNodes, nodeById };
}

export function selectRecentChannels<TChannel extends { id: string }>(
  activeChannels: TChannel[],
  recentChannelIds: string[],
  limit = 6,
): TChannel[] {
  const byId = new Map(activeChannels.map((ch) => [ch.id, ch]));
  const result: TChannel[] = [];
  for (const id of recentChannelIds) {
    const ch = byId.get(id);
    if (ch && !result.some((existing) => existing.id === ch.id)) {
      result.push(ch);
      if (result.length >= limit) break;
    }
  }
  return result;
}
