import type { Hono } from "hono";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import type { SkillRoot } from "@orgops/skills";

type SkillsDeps = {
  SKILL_ROOTS: SkillRoot[];
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  listSkills: (root: SkillRoot) => any;
  requireAuth: (c: any, next: any) => Response | Promise<Response>;
};

const SKIPPED_DIRS = new Set(["node_modules", ".git", ".DS_Store"]);
const MAX_SKILL_FILES = 200;

function listSkillFiles(skillDir: string): Array<{ path: string; size: number }> {
  const realRoot = realpathSync(skillDir);
  const files: Array<{ path: string; size: number }> = [];

  function walk(dir: string) {
    if (files.length >= MAX_SKILL_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_SKILL_FILES) return;
      if (SKIPPED_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      let lstat;
      try {
        lstat = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        walk(fullPath);
      } else if (lstat.isFile()) {
        const rel = relative(realRoot, fullPath).split(sep).join("/");
        files.push({ path: rel, size: lstat.size });
      }
    }
  }

  walk(realRoot);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function contentTypeForSkillFile(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".md") return "text/markdown; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return "text/javascript; charset=utf-8";
  }
  if (ext === ".txt" || ext === ".sh" || ext === ".py" || ext === ".yaml" || ext === ".yml") {
    return "text/plain; charset=utf-8";
  }
  return "application/octet-stream";
}

export function registerSkillsRoutes(app: Hono<any>, deps: SkillsDeps) {
  const { SKILL_ROOTS, jsonResponse, listSkills, requireAuth } = deps;

  function loadAllSkills() {
    const merged = SKILL_ROOTS.flatMap((root) => listSkills(root));
    return merged.filter((skill, index, array) => {
      return array.findIndex((candidate) => candidate.name === skill.name) === index;
    });
  }

  function findSkillByName(name: string) {
    return loadAllSkills().find((skill) => skill.name === name) ?? null;
  }

  app.get("/api/skills", requireAuth, (c) => {
    return jsonResponse(c, loadAllSkills());
  });

  app.get("/api/skills/:name", requireAuth, (c) => {
    const name = decodeURIComponent(c.req.param("name") ?? "").trim();
    const skill = findSkillByName(name);
    if (!skill || !skill.path || !existsSync(skill.path)) {
      return jsonResponse(c, { error: "Skill not found" }, 404);
    }
    const skillMdPath = join(skill.path, "SKILL.md");
    const skillMarkdown = existsSync(skillMdPath) ? readFileSync(skillMdPath, "utf8") : "";
    const files = listSkillFiles(skill.path);
    return jsonResponse(c, {
      name: skill.name,
      description: skill.description ?? "",
      source: skill.source ?? "local",
      skillMarkdown,
      files,
    });
  });

  app.get("/api/skills/:name/files/*", requireAuth, (c) => {
    const name = decodeURIComponent(c.req.param("name") ?? "").trim();
    const skill = findSkillByName(name);
    if (!skill || !skill.path || !existsSync(skill.path)) {
      return jsonResponse(c, { error: "Skill not found" }, 404);
    }
    const rawUrl = new URL(c.req.url);
    const prefix = `/api/skills/${encodeURIComponent(name)}/files/`;
    const altPrefix = `/api/skills/${name}/files/`;
    let relRaw = "";
    if (rawUrl.pathname.startsWith(prefix)) {
      relRaw = rawUrl.pathname.slice(prefix.length);
    } else if (rawUrl.pathname.startsWith(altPrefix)) {
      relRaw = rawUrl.pathname.slice(altPrefix.length);
    } else {
      const marker = "/files/";
      const idx = rawUrl.pathname.indexOf(marker);
      relRaw = idx >= 0 ? rawUrl.pathname.slice(idx + marker.length) : "";
    }
    let relPath = "";
    try {
      relPath = decodeURIComponent(relRaw).replace(/^\/+/, "");
    } catch {
      return jsonResponse(c, { error: "Invalid file path encoding" }, 400);
    }
    if (!relPath || relPath.includes("\0") || relPath.split("/").includes("..")) {
      return jsonResponse(c, { error: "Invalid skill file path" }, 400);
    }
    const realRoot = realpathSync(skill.path);
    const candidate = resolve(realRoot, relPath);
    if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${sep}`)) {
      return jsonResponse(c, { error: "Path outside skill directory" }, 403);
    }
    if (!existsSync(candidate)) {
      return jsonResponse(c, { error: "Skill file not found" }, 404);
    }
    const realCandidate = realpathSync(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${sep}`)) {
      return jsonResponse(c, { error: "Symlink outside skill directory" }, 403);
    }
    const st = statSync(realCandidate);
    if (!st.isFile()) {
      return jsonResponse(c, { error: "Skill path is not a file" }, 400);
    }
    const bytes = readFileSync(realCandidate);
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": contentTypeForSkillFile(realCandidate),
        "cache-control": "no-store",
      },
    });
  });
}
