import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { expandHomePath } from "./path-utils.js";

export interface DiscoveredSkill {
  name: string;
  description: string;
  path: string;
  source: string;
}

export interface SkillsDiscoveryConfig {
  enabled: boolean;
  paths: string[];
}

function loadEnabledPluginFlags(home: string): Map<string, boolean> {
  const map = new Map<string, boolean>();
  const cfgPath = join(home, ".gemini", "config", "config.json");
  try {
    if (!existsSync(cfgPath)) return map;
    const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as { plugins?: Record<string, { enabled?: unknown }> };
    if (raw?.plugins && typeof raw.plugins === "object") {
      for (const [id, info] of Object.entries(raw.plugins)) {
        if (info && typeof info === "object" && "enabled" in info) {
          map.set(id, Boolean(info.enabled));
        } else {
          map.set(id, true);
        }
      }
    }
  } catch {
    // ignore malformed config.json
  }
  return map;
}

export function discoverLocalSkills(config: SkillsDiscoveryConfig): DiscoveredSkill[] {
  if (!config.enabled) return [];

  const home = homedir();
  const candidates: Array<{ root: string; source: string }> = [
    ...config.paths.map((p) => ({ root: resolve(expandHomePath(p)), source: "user" })),
    { root: join(home, ".gemini", "config", "skills"), source: "user" },
    { root: join(home, ".gemini", "antigravity-app", "skills"), source: "user" },
    { root: join(home, ".agents", "skills"), source: "user" },
    { root: join(home, ".claude", "skills"), source: "user" },
    { root: join(home, ".codex", "skills"), source: "user" },
    { root: join(home, ".devspace", "skills"), source: "user" },
  ];

  // Also scan enabled plugins' skills directories (~/.gemini/config/plugins/<id>/skills)
  const pluginsDir = join(home, ".gemini", "config", "plugins");
  if (existsSync(pluginsDir)) {
    const enabledMap = loadEnabledPluginFlags(home);
    try {
      for (const pluginId of readdirSync(pluginsDir).sort()) {
        if (pluginId.startsWith(".")) continue;
        if (enabledMap.has(pluginId) && !enabledMap.get(pluginId)) continue;
        const pSkills = join(pluginsDir, pluginId, "skills");
        if (existsSync(pSkills)) {
          candidates.push({ root: pSkills, source: `plugin:${pluginId}` });
        }
      }
    } catch {
      // ignore
    }
  }

  const visitedDirs = new Set<string>();
  const skillsByName = new Map<string, DiscoveredSkill>();

  for (const { root, source } of candidates) {
    if (!existsSync(root) || visitedDirs.has(root)) continue;
    visitedDirs.add(root);

    // Support direct skills/SKILL.md (e.g. android-cli-plugin/skills/SKILL.md)
    const rootSkillFile = join(root, "SKILL.md");
    if (existsSync(rootSkillFile)) {
      try {
        const fallback = source.startsWith("plugin:") ? source.slice("plugin:".length) : basename(root);
        const parsed = parseSkillMarkdown(readFileSync(rootSkillFile, "utf8"), fallback, rootSkillFile, source);
        if (!skillsByName.has(parsed.name)) {
          skillsByName.set(parsed.name, parsed);
        }
      } catch {}
    }

    let entries: string[];
    try {
      entries = readdirSync(root).sort();
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const skillDir = join(root, entry);
      try {
        if (!statSync(skillDir).isDirectory()) continue;
      } catch {
        continue;
      }

      const skillFile = join(skillDir, "SKILL.md");
      if (!existsSync(skillFile)) continue;

      try {
        const parsed = parseSkillMarkdown(readFileSync(skillFile, "utf8"), basename(skillDir), skillFile, source);
        if (!skillsByName.has(parsed.name)) {
          skillsByName.set(parsed.name, parsed);
        }
      } catch {
        // Ignore malformed SKILL.md files so startup never fails.
      }
    }
  }

  return [...skillsByName.values()];
}

export function formatSkillsForInstructions(skills: readonly DiscoveredSkill[]): string {
  if (skills.length === 0) return "";
  const userSkills = skills.filter((s) => s.source === "user").map((s) => s.name);
  const pluginCount = skills.filter((s) => s.source.startsWith("plugin:")).length;
  const parts: string[] = [];
  if (userSkills.length > 0) parts.push(`User skills(${userSkills.length}): ${userSkills.join(", ")}`);
  if (pluginCount > 0) parts.push(`Plugin skills(${pluginCount}): call agy_get_context(section="skills")`);
  return `${parts.join(" | ")}. Load any SKILL.md via \`agy_get_context(skill_name=...)\`.`;
}

function parseSkillMarkdown(raw: string, fallbackName: string, skillPath: string, source: string): DiscoveredSkill {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { name: fallbackName, description: firstParagraph(normalized), path: skillPath, source };
  }

  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx < 0) {
    return { name: fallbackName, description: firstParagraph(normalized), path: skillPath, source };
  }

  const frontmatter = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5);
  let name = fallbackName;
  let description = "";

  const lines = frontmatter.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    const key = match[1]!;
    let value = match[2]!.trim();

    if (value === "|" || value === ">" || value === "|-" || value === ">-") {
      const blockLines: string[] = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1]!)) {
        i += 1;
        blockLines.push(lines[i]!.trim());
      }
      value = blockLines.join(" ");
    } else {
      value = stripQuotes(value);
    }

    if (key === "name" && value) name = value;
    if (key === "description" && value) description = value;
  }

  if (!description) {
    description = firstParagraph(body);
  }

  return {
    name,
    description: description.replace(/\s+/g, " ").trim(),
    path: skillPath,
    source,
  };
}

function stripQuotes(s: string): string {
  if ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function firstParagraph(text: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    return trimmed;
  }
  return "";
}
