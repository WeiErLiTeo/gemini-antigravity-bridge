import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { BridgeToolCallResult, ExposedMcpTool } from "./agy-bridge.js";
import { cleanGeminiToolSchema } from "./schema-clean.js";
import { discoverLocalSkills, type SkillsDiscoveryConfig } from "./skills.js";

export const AGY_CONTEXT_TOOL_NAME = "agy_get_context";

const SECRET_KEY_RE = /(token|secret|password|passwd|api[_-]?key|private[_-]?key|auth|cookie|credential)/i;

function sanitizeValue(val: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated]";
  if (val === null || val === undefined) return val;
  if (typeof val === "string") {
    if (val.length > 500) return val.slice(0, 500) + "...[truncated]";
    if (/^(?:cf[kua]_|gh[pou]_|sk-|AIza|eyJ[A-Za-z0-9_-]{20,})/.test(val)) {
      return "[REDACTED]";
    }
    return val;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 100).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function getEnabledPluginMap(homeDir = homedir()): Map<string, boolean> {
  const map = new Map<string, boolean>();
  const cfg = readJsonSafe(join(homeDir, ".gemini", "config", "config.json"));
  const plugins = cfg?.plugins;
  if (plugins && typeof plugins === "object") {
    for (const [id, info] of Object.entries(plugins as Record<string, unknown>)) {
      if (info && typeof info === "object" && "enabled" in info) {
        map.set(id, Boolean((info as { enabled?: unknown }).enabled));
      } else {
        map.set(id, true);
      }
    }
  }
  return map;
}

export function agyContextToolDefinition(): ExposedMcpTool {
  return {
    name: AGY_CONTEXT_TOOL_NAME,
    description:
      "Read live Antigravity user preferences, global/plugin AI rules (AGENTS.md & rules/*.md), all enabled user/plugin skills (SKILL.md), installed plugins, and local MCP server catalog without restarting the bridge. Secrets are automatically redacted.",
    inputSchema: cleanGeminiToolSchema({
      type: "object",
      properties: {
        section: {
          type: "string",
          enum: ["overview", "rules", "skills", "plugins", "mcp_servers", "user_settings"],
          description: "Which live configuration section to inspect (default: overview).",
        },
        skill_name: {
          type: "string",
          description: "Optional skill name to locate (across both user and enabled plugin skills) and return its SKILL.md content.",
        },
        rule_name: {
          type: "string",
          description: "Optional rule filename (e.g. 'AGENTS.md', 'agy_sdd_workflow.md') or plugin ID to read full rule markdown.",
        },
      },
    }),
  };
}

export function callAgyContextTool(
  args: Record<string, unknown> | undefined,
  skillsConfig: SkillsDiscoveryConfig,
  homeDir = homedir(),
): BridgeToolCallResult {
  const cfgRoot = join(homeDir, ".gemini", "config");
  const section = typeof args?.section === "string" ? args.section.trim() : "overview";
  const skillName = typeof args?.skill_name === "string" ? args.skill_name.trim() : "";
  const ruleName = typeof args?.rule_name === "string" ? args.rule_name.trim() : "";

  const skills = discoverLocalSkills(skillsConfig);

  // Direct skill lookup
  if (skillName) {
    const lower = skillName.toLowerCase();
    const matched = skills.find((s) => s.name.toLowerCase() === lower)
      ?? skills.find((s) => s.name.toLowerCase().includes(lower));
    if (!matched) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            ok: false,
            error: `Skill not found: ${skillName}`,
            availableSkills: skills.map((s) => ({ name: s.name, source: s.source })),
          }, null, 2),
        }],
        isError: true,
      };
    }
    let body = "";
    try {
      body = readFileSync(matched.path, "utf8");
      if (body.length > 24_000) body = body.slice(0, 24_000) + "\n...[truncated]";
    } catch (e) {
      body = `Failed to read ${matched.path}: ${String(e)}`;
    }
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          ok: true,
          skill: { name: matched.name, source: matched.source, path: matched.path, description: matched.description },
          content: body,
        }, null, 2),
      }],
    };
  }

  // Direct rule lookup
  if (ruleName) {
    const clean = basename(ruleName);
    const candidates = [
      join(cfgRoot, clean),
      join(cfgRoot, "rules", clean),
      join(cfgRoot, "rules", clean.endsWith(".md") ? clean : `${clean}.md`),
      join(cfgRoot, "plugins", clean, "rules", "AGENTS.md"),
    ];
    const found = candidates.find((p) => existsSync(p) && statSync(p).isFile());
    if (!found) {
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: `Rule file not found: ${ruleName}` }, null, 2) }],
        isError: true,
      };
    }
    let body = readFileSync(found, "utf8");
    if (body.length > 24_000) body = body.slice(0, 24_000) + "\n...[truncated]";
    return {
      content: [{ type: "text", text: JSON.stringify({ ok: true, path: found, content: body }, null, 2) }],
    };
  }

  const enabledMap = getEnabledPluginMap(homeDir);
  const rulesDir = join(cfgRoot, "rules");
  const userRuleFiles: Array<{ name: string; path: string; sizeBytes: number; firstHeading: string }> = [];
  const agentsPath = join(cfgRoot, "AGENTS.md");
  if (existsSync(agentsPath)) {
    const raw = readFileSync(agentsPath, "utf8");
    userRuleFiles.push({
      name: "AGENTS.md",
      path: agentsPath,
      sizeBytes: Buffer.byteLength(raw),
      firstHeading: (raw.split("\n").find((l) => l.trim().startsWith("#")) || "").trim(),
    });
  }
  if (existsSync(rulesDir)) {
    for (const f of readdirSync(rulesDir).filter((x) => x.endsWith(".md")).sort()) {
      const p = join(rulesDir, f);
      try {
        const raw = readFileSync(p, "utf8");
        userRuleFiles.push({
          name: f,
          path: p,
          sizeBytes: Buffer.byteLength(raw),
          firstHeading: (raw.split("\n").find((l) => l.trim().startsWith("#")) || "").trim(),
        });
      } catch {}
    }
  }

  const pluginsDir = join(cfgRoot, "plugins");
  const pluginList: Array<{ id: string; enabled: boolean; hasRules: boolean; skillCount: number }> = [];
  const pluginRuleFiles: Array<{ plugin: string; path: string }> = [];
  if (existsSync(pluginsDir)) {
    for (const id of readdirSync(pluginsDir).sort()) {
      const pdir = join(pluginsDir, id);
      try {
        if (!statSync(pdir).isDirectory()) continue;
      } catch {
        continue;
      }
      const enabled = enabledMap.has(id) ? Boolean(enabledMap.get(id)) : true;
      const rpath = join(pdir, "rules", "AGENTS.md");
      const hasRules = existsSync(rpath);
      if (enabled && hasRules) {
        pluginRuleFiles.push({ plugin: id, path: rpath });
      }
      const skillCount = skills.filter((s) => s.source === `plugin:${id}`).length;
      pluginList.push({ id, enabled, hasRules, skillCount });
    }
  }

  if (section === "rules") {
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          ok: true,
          hint: "Pass rule_name to read the full markdown of any rule or plugin AGENTS.md.",
          userRules: userRuleFiles,
          enabledPluginRules: pluginRuleFiles,
        }, null, 2),
      }],
    };
  }

  if (section === "skills") {
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          ok: true,
          total: skills.length,
          hint: "Pass skill_name to read the full SKILL.md content.",
          skills: skills.map((s) => ({
            name: s.name,
            source: s.source,
            path: s.path,
            description: s.description.slice(0, 140),
          })),
        }, null, 2),
      }],
    };
  }

  if (section === "plugins") {
    return {
      content: [{
        type: "text",
        text: JSON.stringify({ ok: true, plugins: pluginList }, null, 2),
      }],
    };
  }

  if (section === "mcp_servers") {
    const mcpCfg = readJsonSafe(join(cfgRoot, "mcp_config.json"));
    const serversRaw = (mcpCfg?.mcpServers && typeof mcpCfg.mcpServers === "object")
      ? (mcpCfg.mcpServers as Record<string, unknown>)
      : {};
    const localMcp: Array<{ name: string; command?: string; note: string }> = [];
    for (const [name, def] of Object.entries(serversRaw)) {
      const cmd = def && typeof def === "object" && typeof (def as { command?: unknown }).command === "string"
        ? (def as { command: string }).command
        : undefined;
      localMcp.push({ name, command: cmd, note: "Configured in local Antigravity mcp_config.json" });
    }
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          ok: true,
          note: "Cloud bridge exposes read_file, write_file, edit_file, run_command, manage_task, execute, agy_get_context, mirror_create_chat, mirror_append_message. Local Antigravity MCP servers below are listed for awareness.",
          localMcpServers: localMcp,
        }, null, 2),
      }],
    };
  }

  if (section === "user_settings") {
    const cfg = readJsonSafe(join(cfgRoot, "config.json"));
    const settings = cfg?.userSettings && typeof cfg.userSettings === "object"
      ? sanitizeValue(cfg.userSettings)
      : {};
    return {
      content: [{
        type: "text",
        text: JSON.stringify({ ok: true, userSettings: settings }, null, 2),
      }],
    };
  }

  // overview
  const cfg = readJsonSafe(join(cfgRoot, "config.json"));
  const us = (cfg?.userSettings && typeof cfg.userSettings === "object")
    ? (cfg.userSettings as Record<string, unknown>)
    : {};
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        ok: true,
        userRules: userRuleFiles.map((r) => r.name),
        enabledPlugins: pluginList.filter((p) => p.enabled).map((p) => p.id),
        disabledPlugins: pluginList.filter((p) => !p.enabled).map((p) => p.id),
        skillCounts: {
          total: skills.length,
          user: skills.filter((s) => s.source === "user").length,
          plugin: skills.filter((s) => s.source.startsWith("plugin:")).length,
        },
        userPreferences: {
          dictationLanguages: us.dictationLanguages ?? null,
          permissionPreset: us.permissionPreset ?? null,
          nonWorkspaceFileAccessPolicy: us.nonWorkspaceFileAccessPolicy ?? null,
          themeMode: us.themeMode ?? null,
          enableTerminalSandbox: us.enableTerminalSandbox ?? false,
        },
        usageHint: "Call agy_get_context with section='rules'|'skills'|'plugins'|'mcp_servers'|'user_settings', or skill_name/rule_name for full text.",
      }, null, 2),
    }],
  };
}
