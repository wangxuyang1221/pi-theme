import type { EditorSpec } from "./model.js";

function vscodeFamilyPreset(scheme: string, cli: string): EditorSpec {
  return {
    preferUri: true,
    uri: {
      file: `${scheme}://file{uriPath}`,
      line: `${scheme}://file{uriPath}:{line}`,
      point: `${scheme}://file{uriPath}:{line}:{column}`,
    },
    command: {
      executable: cli,
      allowBareExecutable: true,
      args: {
        file: ["--", "{file}"],
        line: ["--goto", "{file}:{line}"],
        point: ["--goto", "{file}:{line}:{column}"],
      },
    },
  };
}

function queryFileUrlPreset(
  scheme: string,
  command: NonNullable<EditorSpec["command"]>,
): EditorSpec {
  return {
    preferUri: true,
    uri: {
      file: `${scheme}://open?url={fileUrl}`,
      line: `${scheme}://open?url={fileUrl}&line={line}`,
      point: `${scheme}://open?url={fileUrl}&line={line}&column={column}`,
    },
    command,
  };
}

function jetbrainsPreset(cli: string): EditorSpec {
  return {
    preferUri: false,
    command: {
      executable: cli,
      allowBareExecutable: true,
      args: {
        file: ["{file}"],
        line: ["--line", "{line}", "{file}"],
        point: ["--line", "{line}", "--column", "{column}", "{file}"],
      },
    },
  };
}

/**
 * Built-in editor presets normalized to `Variants`.
 * URI-capable presets default to `preferUri: true` so GUI editors work without CLI shims on PATH.
 */
export const BUILTIN_EDITOR_PRESETS: ReadonlyMap<string, EditorSpec> = new Map<string, EditorSpec>([
  ["vscode", vscodeFamilyPreset("vscode", "code")],
  ["vscode-insiders", vscodeFamilyPreset("vscode-insiders", "code-insiders")],
  ["vscodium", vscodeFamilyPreset("vscodium", "codium")],
  ["cursor", vscodeFamilyPreset("cursor", "cursor")],
  ["windsurf", vscodeFamilyPreset("windsurf", "windsurf")],
  ["antigravity", vscodeFamilyPreset("antigravity", "antigravity")],
  ["trae", vscodeFamilyPreset("trae", "trae")],
  [
    "zed",
    {
      preferUri: true,
      uri: {
        file: "zed://file{uriPath}",
        line: "zed://file{uriPath}:{line}",
        point: "zed://file{uriPath}:{line}:{column}",
      },
      command: {
        executable: "zed",
        allowBareExecutable: true,
        args: {
          file: ["{file}"],
          line: ["{file}:{line}"],
          point: ["{file}:{line}:{column}"],
        },
      },
    },
  ],
  [
    "textmate",
    queryFileUrlPreset("txmt", {
      executable: "mate",
      allowBareExecutable: true,
      args: {
        file: ["{file}"],
        line: ["--line", "{line}", "{file}"],
        point: ["--line", "{line}:{column}", "{file}"],
      },
    }),
  ],
  [
    "macvim",
    queryFileUrlPreset("mvim", {
      executable: "mvim",
      allowBareExecutable: true,
      args: {
        file: ["{file}"],
        line: ["+{line}", "{file}"],
        point: ["+call cursor({line},{column})", "{file}"],
      },
    }),
  ],
  [
    "sublime",
    {
      preferUri: false,
      command: {
        executable: "subl",
        allowBareExecutable: true,
        args: {
          file: ["{file}"],
          line: ["{file}:{line}"],
          point: ["{file}:{line}:{column}"],
        },
      },
    },
  ],
  ["idea", jetbrainsPreset("idea")],
  ["webstorm", jetbrainsPreset("webstorm")],
  ["pycharm", jetbrainsPreset("pycharm")],
  ["goland", jetbrainsPreset("goland")],
  ["clion", jetbrainsPreset("clion")],
  ["rider", jetbrainsPreset("rider")],
  ["phpstorm", jetbrainsPreset("phpstorm")],
  ["rubymine", jetbrainsPreset("rubymine")],
  [
    "xcode",
    {
      preferUri: false,
      command: {
        executable: "xed",
        allowBareExecutable: true,
        args: {
          file: ["{file}"],
          line: ["--line", "{line}", "{file}"],
        },
      },
    },
  ],
  [
    "nova",
    {
      preferUri: false,
      command: {
        executable: "nova",
        allowBareExecutable: true,
        args: {
          file: ["open", "{file}"],
          line: ["open", "-l", "{line}", "{file}"],
          point: ["open", "-l", "{line}:{column}", "{file}"],
        },
      },
    },
  ],
]);

export const RESERVED_EDITOR_IDS: ReadonlySet<string> = new Set([
  "system",
  ...BUILTIN_EDITOR_PRESETS.keys(),
]);
