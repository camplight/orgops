import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listSkills, listSkillsFromRoots, loadSkillEventShapes, resolveSkillRoots } from "./index";

describe("skills", () => {
  it("reads built-in skills", () => {
    const skillsDir = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", "skills");
    const skills = listSkills({ path: skillsDir });
    expect(skills.length).toBeGreaterThan(0);
    expect(skills.find((skill) => skill.name === "secrets")).toBeTruthy();
    expect(skills.find((skill) => skill.name === "claude-code")).toBeTruthy();
    expect(skills.find((skill) => skill.name === "codex")).toBeTruthy();
    expect(skills.find((skill) => skill.name === "cursor")).toBeTruthy();
    expect(skills.find((skill) => skill.name === "grok-build")).toBeTruthy();
    expect(skills.find((skill) => skill.name === "antigravity")).toBeTruthy();
  });

  it("skips malformed skill frontmatter and keeps loading others", () => {
    const root = mkdtempSync(join(tmpdir(), "orgops-skills-test-"));
    const validDir = join(root, "valid");
    const brokenDir = join(root, "broken");
    mkdirSync(validDir, { recursive: true });
    mkdirSync(brokenDir, { recursive: true });

    writeFileSync(
      join(validDir, "SKILL.md"),
      [
        "---",
        "name: valid",
        'description: "Valid skill"',
        "---",
        "# Valid",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(brokenDir, "SKILL.md"),
      [
        "---",
        "name: broken",
        "description: bad: frontmatter",
        "---",
        "# Broken",
      ].join("\n"),
      "utf-8",
    );

    try {
      const skills = listSkills({ path: root });
      expect(skills.map((skill) => skill.name)).toEqual(["valid"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads skill-provided TypeScript event shapes", async () => {
    const root = mkdtempSync(join(tmpdir(), "orgops-skills-events-test-"));
    const skillDir = join(root, "bridge");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: bridge",
        'description: "Bridge skill"',
        "---",
        "# Bridge",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(skillDir, "event-shapes.ts"),
      [
        "export const eventShapes = [",
        "  {",
        '    type: "bridge.event",',
        '    description: "Bridge event",',
        "    payloadExample: { ok: true },",
        "  },",
        "];",
      ].join("\n"),
      "utf-8",
    );

    try {
      const skills = listSkills({ path: root });
      const loaded = await loadSkillEventShapes(skills);
      expect(loaded.errors).toEqual([]);
      expect(loaded.shapes.some((shape) => shape.type === "bridge.event")).toBe(
        true,
      );
      expect(
        loaded.shapes.find((shape) => shape.type === "bridge.event")?.source,
      ).toBe("skill:bridge");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves default and extra roots from ORGOPS_SKILL_ROOTS", () => {
    const roots = resolveSkillRoots("/tmp/orgops", "skills-extra,/opt/custom-skills");
    expect(roots.map((root) => root.path)).toEqual([
      resolve("/tmp/orgops/skills"),
      resolve("/tmp/orgops/skills-extra"),
      resolve("/opt/custom-skills"),
    ]);
  });

  it("merges skills from multiple roots with first-name-wins", () => {
    const root = mkdtempSync(join(tmpdir(), "orgops-skills-multi-root-test-"));
    const rootA = join(root, "a");
    const rootB = join(root, "b");
    const onlyA = join(rootA, "only-a");
    const dupA = join(rootA, "dup");
    const dupB = join(rootB, "dup");
    mkdirSync(onlyA, { recursive: true });
    mkdirSync(dupA, { recursive: true });
    mkdirSync(dupB, { recursive: true });
    writeFileSync(
      join(onlyA, "SKILL.md"),
      ["---", "name: only-a", 'description: "Only A"', "---"].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(dupA, "SKILL.md"),
      ["---", "name: dup", 'description: "Dup A"', "---"].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(dupB, "SKILL.md"),
      ["---", "name: dup", 'description: "Dup B"', "---"].join("\n"),
      "utf-8",
    );
    try {
      const merged = listSkillsFromRoots([{ path: rootA }, { path: rootB }]);
      expect(new Set(merged.map((skill) => skill.name))).toEqual(new Set(["only-a", "dup"]));
      expect(merged.find((skill) => skill.name === "dup")?.description).toBe("Dup A");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
