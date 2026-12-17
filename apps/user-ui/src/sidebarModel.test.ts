import { describe, expect, it } from "vitest";
import {
  buildFolderTree,
  DEFAULT_SIDEBAR_GROUP_ORDER,
  getFolderBreadcrumb,
  isDescendantFolder,
  moveGroupByOffset,
  normalizeGroupOrder,
  reorderGroupList,
  selectRecentChannels,
  type SidebarFolder,
} from "./sidebarModel";

describe("sidebarModel", () => {
  it("normalizes and reorders sidebar groups safely", () => {
    expect(normalizeGroupOrder(["recents", "direct"])).toEqual([
      "recents",
      "direct",
      "pinned",
      "folders",
      "channels",
      "shared",
    ]);

    const dragged = reorderGroupList(DEFAULT_SIDEBAR_GROUP_ORDER, "recents", "pinned");
    expect(dragged[0]).toBe("recents");
    expect(dragged[1]).toBe("pinned");

    const nudged = moveGroupByOffset(dragged, "recents", 1);
    expect(nudged[0]).toBe("pinned");
    expect(nudged[1]).toBe("recents");
  });

  it("builds nested folder trees, tracks pinned folders, and detects cycles", () => {
    const folders: SidebarFolder[] = [
      { id: "f-root", name: "Engineering", parentFolderId: null, position: 0, pinned: false, collapsed: false },
      { id: "f-sub", name: "Infra", parentFolderId: "f-root", position: 0, pinned: true, collapsed: false },
      { id: "f-leaf", name: "Alerts", parentFolderId: "f-sub", position: 0, pinned: false, collapsed: false },
    ];
    const channels = [
      { id: "c1", name: "alerts-prod" },
      { id: "c2", name: "deploy" },
    ];
    const channelFolderMap = { c1: "f-leaf", c2: "f-root" };

    const { roots, pinnedNodes } = buildFolderTree(
      folders,
      channelFolderMap,
      channels,
      (items) => items,
    );

    expect(roots).toHaveLength(1);
    expect(roots[0]?.folder.id).toBe("f-root");
    expect(roots[0]?.totalChannelCount).toBe(2);
    expect(roots[0]?.children[0]?.folder.id).toBe("f-sub");
    expect(roots[0]?.children[0]?.children[0]?.folder.id).toBe("f-leaf");
    expect(pinnedNodes.map((n) => n.folder.id)).toEqual(["f-sub"]);

    expect(isDescendantFolder(folders, "f-leaf", "f-root")).toBe(true);
    expect(isDescendantFolder(folders, "f-root", "f-leaf")).toBe(false);
    expect(getFolderBreadcrumb(folders, "f-leaf")).toBe("Engineering / Infra / Alerts");
  });

  it("returns recent active channels in recency order capped to limit", () => {
    const channels = [
      { id: "c1" },
      { id: "c2" },
      { id: "c3" },
      { id: "c4" },
    ];
    expect(
      selectRecentChannels(channels, ["c3", "missing", "c1", "c3", "c2", "c4"], 3).map(
        (c) => c.id,
      ),
    ).toEqual(["c3", "c1", "c2"]);
  });
});
