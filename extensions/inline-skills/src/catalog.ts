import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { parseFrontmatter, type ExtensionAPI, type SlashCommandInfo } from "@earendil-works/pi-coding-agent";

export interface SkillRecord {
  name: string;
  description: string;
  location: string;
  baseDir: string;
  scope: string;
  manualOnly: boolean;
}

export class SkillCatalog {
  private readonly frontmatterCache = new Map<string, { mtimeMs: number; manualOnly: boolean }>();

  constructor(private readonly getCommands: ExtensionAPI["getCommands"]) {}

  /** Build the active skill catalog from Pi's official command registry (`source === "skill"`). */
  snapshot(): Map<string, SkillRecord> {
    const map = new Map<string, SkillRecord>();
    let commands: SlashCommandInfo[];
    try {
      commands = this.getCommands();
    } catch {
      return map;
    }
    for (const cmd of commands) {
      if (cmd.source !== "skill" || !cmd.name.startsWith("skill:")) continue;
      const name = cmd.name.slice("skill:".length);
      const location = cmd.sourceInfo.path;
      const baseDir = dirname(location);
      const manualOnly = this.readManualOnly(location);
      map.set(name, {
        name,
        description: cmd.description ?? "",
        location,
        baseDir,
        scope: cmd.sourceInfo.scope,
        manualOnly,
      });
    }
    return map;
  }

  invalidate(): void {
    this.frontmatterCache.clear();
  }

  private readManualOnly(location: string): boolean {
    try {
      const mtimeMs = statSync(location).mtimeMs;
      const cached = this.frontmatterCache.get(location);
      if (cached && cached.mtimeMs === mtimeMs) {
        return cached.manualOnly;
      }
      const parsed = parseFrontmatter<{ "disable-model-invocation"?: boolean }>(readFileSync(location, "utf8"));
      const manualOnly = parsed.frontmatter["disable-model-invocation"] === true;
      this.frontmatterCache.set(location, { mtimeMs, manualOnly });
      return manualOnly;
    } catch {
      return false;
    }
  }
}
