import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentCorpError, invariant } from "./errors.js";
import type { OrgConfig, RoleDefinition } from "./types.js";

export type OrgTemplateName = "pair" | "trio" | "solo";

export const ORG_TEMPLATES: Record<OrgTemplateName, string> = {
  pair: `[company]
name = "My Agent Company"

[limits]
max_request_body_bytes = 2097152
max_message_payload_bytes = 1048576
max_artifact_bytes = 5242880
default_page_size = 50
max_page_size = 200
max_audit_payload_bytes = 65536

[[roles]]
id = "architect"
display_name = "Architect"
model = "openai/codex"
interface = "mcp"
capabilities = ["propose_plan", "review", "approve_merge"]
allowed_peers = ["developer"]
artifact_visibility = ["architect", "developer"]

[[roles]]
id = "developer"
display_name = "Developer"
model = "any/mcp-capable-agent"
interface = "mcp"
capabilities = ["write_code", "run_tests", "report"]
allowed_peers = ["architect"]
artifact_visibility = ["architect", "developer"]

# Higher priority rules win. If no rule matches, human approval is required.
[[policies]]
id = "gate-critical-proposals"
subject = "message"
message_type = "proposal"
priority = 200
action = "require_human"

[[policies]]
id = "allow-read-only-status-updates"
subject = "message"
message_type = "status_update"
priority = 100
risk_tags = ["read_only"]
action = "auto_approve"

[[policies]]
id = "allow-read-only-reports"
subject = "message"
message_type = "report"
priority = 100
risk_tags = ["read_only"]
action = "auto_approve"

[[policies]]
id = "allow-progress-updates"
subject = "task"
priority = 50
to_status = "in_progress"
action = "auto_approve"

[[policies]]
id = "gate-task-completion"
subject = "task"
priority = 100
to_status = "completed"
action = "require_human"
`,
  trio: `[company]
name = "My Agent Engineering Team"

[limits]
max_request_body_bytes = 2097152
max_message_payload_bytes = 1048576
max_artifact_bytes = 5242880
default_page_size = 50
max_page_size = 200
max_audit_payload_bytes = 65536

[[roles]]
id = "architect"
display_name = "Architect"
model = "openai/codex"
interface = "mcp"
capabilities = ["propose_plan", "review", "approve_merge"]
allowed_peers = ["developer", "reviewer"]
artifact_visibility = "all"

[[roles]]
id = "developer"
display_name = "Developer"
model = "any/mcp-capable-agent"
interface = "mcp"
capabilities = ["write_code", "run_tests", "report"]
allowed_peers = ["architect", "reviewer"]
artifact_visibility = "all"

[[roles]]
id = "reviewer"
display_name = "QA & Reviewer"
model = "anthropic/claude"
interface = "mcp"
capabilities = ["review", "run_tests", "verdict"]
allowed_peers = ["architect", "developer"]
artifact_visibility = "all"

[[policies]]
id = "gate-critical-proposals"
subject = "message"
message_type = "proposal"
priority = 200
action = "require_human"

[[policies]]
id = "allow-read-only-status-updates"
subject = "message"
message_type = "status_update"
priority = 100
risk_tags = ["read_only"]
action = "auto_approve"

[[policies]]
id = "allow-read-only-reports"
subject = "message"
message_type = "report"
priority = 100
risk_tags = ["read_only"]
action = "auto_approve"

[[policies]]
id = "allow-read-only-reviews"
subject = "message"
message_type = "review"
priority = 100
risk_tags = ["read_only"]
action = "auto_approve"

[[policies]]
id = "allow-progress-updates"
subject = "task"
priority = 50
to_status = "in_progress"
action = "auto_approve"

[[policies]]
id = "allow-review-submission"
subject = "task"
priority = 150
from_status = "in_progress"
to_status = "awaiting_review"
action = "auto_approve"

[[policies]]
id = "gate-task-completion"
subject = "task"
priority = 100
to_status = "completed"
action = "require_human"
`,
  solo: `[company]
name = "Solo Agent Workspace"

[limits]
max_request_body_bytes = 2097152
max_message_payload_bytes = 1048576
max_artifact_bytes = 5242880
default_page_size = 50
max_page_size = 200
max_audit_payload_bytes = 65536

[[roles]]
id = "planner"
display_name = "Planner"
model = "any/reasoning-agent"
interface = "mcp"
capabilities = ["propose_plan", "review"]
allowed_peers = ["executor"]
artifact_visibility = "all"

[[roles]]
id = "executor"
display_name = "Executor"
model = "any/coding-agent"
interface = "mcp"
capabilities = ["write_code", "run_tests", "report"]
allowed_peers = ["planner"]
artifact_visibility = "all"

[[policies]]
id = "gate-proposals"
subject = "message"
message_type = "proposal"
priority = 200
action = "require_human"

[[policies]]
id = "allow-read-only-reports"
subject = "message"
message_type = "report"
priority = 100
risk_tags = ["read_only"]
action = "auto_approve"

[[policies]]
id = "allow-start-work"
subject = "task"
priority = 50
to_status = "in_progress"
action = "auto_approve"

[[policies]]
id = "gate-task-completion"
subject = "task"
priority = 100
to_status = "completed"
action = "require_human"
`,
};

export type SetupClientKind =
  | "claude-desktop"
  | "claude-code"
  | "cursor"
  | "codex"
  | "antigravity"
  | "vscode"
  | "generic";

export interface ClientSetupOptions {
  config: OrgConfig;
  configPath: string;
  client: SetupClientKind;
  role: string;
  useBinary?: boolean | undefined;
  serverName?: string | undefined;
}

export interface ClientSetupOutput {
  client: SetupClientKind;
  role: string;
  serverName: string;
  targetFileHint: string;
  supportsWorkspaceWrite: boolean;
  workspaceRelativePath?: string;
  format: "json" | "toml";
  snippet: string;
  command: string;
  args: string[];
  standingInstructions: string;
  writtenPath?: string;
}

function resolveDefaultCliJsPath(): string {
  try {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const candidate = resolve(currentDir, "cli.js");
    if (existsSync(candidate)) return candidate;
    const distCandidate = resolve(currentDir, "..", "dist", "cli.js");
    if (existsSync(distCandidate)) return distCandidate;
  } catch {
    // fallback
  }
  return resolve("dist/cli.js");
}

export function buildStandingInstructions(config: OrgConfig, role: RoleDefinition): string {
  const peers = role.allowed_peers.length > 0 ? role.allowed_peers.join(", ") : "none";
  const caps = role.capabilities.length > 0 ? role.capabilities.join(", ") : "general";
  return [
    `You are connected to AgentCorp (${config.company.name}) as role '${role.id}' (${role.display_name ?? role.id}).`,
    `Capabilities: ${caps}. Allowed peers: ${peers}.`,
    "",
    "Standing coordination rules:",
    "1. Call `get_work_queue` at session start and after every handoff or status change.",
    "2. Follow the highest-priority applicable item in `nextActions`. Use `accept_handoff` to accept an approved proposal.",
    "3. Keep messages concise: pass `taskId`, `messageId`, `artifactId` references, and brief summaries instead of pasting large files.",
    "4. Store large specs, diffs, logs, or reports via `create_artifact` and retrieve them on demand with `get_artifact`.",
    "5. Include `risk_tags: [\"read_only\"]` on non-mutating reports/status updates when appropriate.",
  ].join("\n");
}

function escapeTomlString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function generateClientSetup(options: ClientSetupOptions): ClientSetupOutput {
  const roleDef = options.config.roles.find((r) => r.id === options.role);
  invariant(roleDef, "UNKNOWN_ROLE", `Role '${options.role}' does not exist in org.toml`);

  const absConfigPath = resolve(options.configPath);
  const serverName = options.serverName ?? `agentcorp-${roleDef.id}`;
  const command = options.useBinary ? "agentcorp" : "node";
  const args = options.useBinary
    ? ["--config", absConfigPath, "mcp", "--role", roleDef.id]
    : [resolveDefaultCliJsPath(), "mcp", "--role", roleDef.id, "--config", absConfigPath];

  const standingInstructions = buildStandingInstructions(options.config, roleDef);

  if (options.client === "codex") {
    const tomlArgs = args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
    const snippet = [
      `[mcp_servers.${serverName}]`,
      `command = "${escapeTomlString(command)}"`,
      `args = [${tomlArgs}]`,
    ].join("\n");
    return {
      client: options.client,
      role: roleDef.id,
      serverName,
      targetFileHint: "~/.codex/config.toml (Windows: %USERPROFILE%\\.codex\\config.toml)",
      supportsWorkspaceWrite: false,
      format: "toml",
      snippet,
      command,
      args,
      standingInstructions,
    };
  }

  if (options.client === "vscode") {
    const snippetObj = {
      servers: {
        [serverName]: {
          type: "stdio",
          command,
          args,
        },
      },
    };
    return {
      client: options.client,
      role: roleDef.id,
      serverName,
      targetFileHint: ".vscode/mcp.json",
      supportsWorkspaceWrite: true,
      workspaceRelativePath: ".vscode/mcp.json",
      format: "json",
      snippet: JSON.stringify(snippetObj, null, 2),
      command,
      args,
      standingInstructions,
    };
  }

  const snippetObj = {
    mcpServers: {
      [serverName]: {
        command,
        args,
      },
    },
  };

  let targetFileHint = "MCP client config JSON";
  let supportsWorkspaceWrite = false;
  let workspaceRelativePath: string | undefined;

  switch (options.client) {
    case "claude-code":
      targetFileHint = ".mcp.json";
      supportsWorkspaceWrite = true;
      workspaceRelativePath = ".mcp.json";
      break;
    case "cursor":
      targetFileHint = ".cursor/mcp.json";
      supportsWorkspaceWrite = true;
      workspaceRelativePath = ".cursor/mcp.json";
      break;
    case "claude-desktop":
      targetFileHint = process.platform === "win32"
        ? "%APPDATA%\\Claude\\claude_desktop_config.json"
        : "~/Library/Application Support/Claude/claude_desktop_config.json";
      break;
    case "antigravity":
      targetFileHint = process.platform === "win32"
        ? "%USERPROFILE%\\.gemini\\config\\mcp_config.json"
        : "~/.gemini/config/mcp_config.json";
      break;
    case "generic":
      targetFileHint = "Any stdio MCP host configuration";
      break;
  }

  return {
    client: options.client,
    role: roleDef.id,
    serverName,
    targetFileHint,
    supportsWorkspaceWrite,
    ...(workspaceRelativePath ? { workspaceRelativePath } : {}),
    format: "json",
    snippet: JSON.stringify(snippetObj, null, 2),
    command,
    args,
    standingInstructions,
  };
}

export function writeWorkspaceMcpConfig(
  setup: ClientSetupOutput,
  targetPath: string,
): string {
  invariant(
    setup.format === "json",
    "UNSUPPORTED_WRITE",
    `Automatic config merging is only supported for JSON client configs (got '${setup.format}')`,
  );
  const absTarget = resolve(targetPath);
  let root: Record<string, unknown> = {};
  if (existsSync(absTarget)) {
    const raw = readFileSync(absTarget, "utf8").trim();
    if (raw.length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new AgentCorpError("INVALID_CONFIG", `Existing file ${absTarget} is not a JSON object`);
      }
      root = parsed as Record<string, unknown>;
    }
  }

  const containerKey = setup.client === "vscode" ? "servers" : "mcpServers";
  const existingContainer = root[containerKey];
  const container: Record<string, unknown> =
    existingContainer && typeof existingContainer === "object" && !Array.isArray(existingContainer)
      ? { ...(existingContainer as Record<string, unknown>) }
      : {};

  container[setup.serverName] = setup.client === "vscode"
    ? { type: "stdio", command: setup.command, args: setup.args }
    : { command: setup.command, args: setup.args };

  root[containerKey] = container;
  mkdirSync(dirname(absTarget), { recursive: true });
  writeFileSync(absTarget, `${JSON.stringify(root, null, 2)}\n`, "utf8");
  return absTarget;
}

export interface AgentCard {
  name: string;
  description: string;
  version: string;
  url: string;
  protocol: string;
  endpoints: {
    mcp: string;
    health: string;
    console: string;
    events: string;
    artifacts: string;
  };
  authentication: {
    schemes: string[];
    description: string;
  };
  capabilities: {
    streaming: boolean;
    approvalGating: boolean;
    idempotency: boolean;
    roleIsolation: boolean;
    artifacts: boolean;
    wakeAdapters: boolean;
  };
  roles: Array<{
    id: string;
    name: string;
    model?: string;
    interface: string;
    skills: string[];
    allowedPeers: string[];
    wakeMode: string;
  }>;
}

export function buildAgentCard(config: OrgConfig, baseUrl: string, version = "0.1.0-alpha.1"): AgentCard {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  return {
    name: config.company.name,
    description: "AgentCorp local-first coordination broker for heterogeneous AI agent teams with human-in-the-loop oversight.",
    version,
    url: normalizedBase,
    protocol: "mcp-streamable-http",
    endpoints: {
      mcp: `${normalizedBase}/mcp`,
      health: `${normalizedBase}/health`,
      console: `${normalizedBase}/console`,
      events: `${normalizedBase}/api/events`,
      artifacts: `${normalizedBase}/api/artifacts`,
    },
    authentication: {
      schemes: ["Bearer"],
      description: "Connection-enforced role bearer tokens for /mcp and admin bearer token for /api/*.",
    },
    capabilities: {
      streaming: true,
      approvalGating: true,
      idempotency: true,
      roleIsolation: true,
      artifacts: true,
      wakeAdapters: config.roles.some((r) => r.wake && r.wake.mode !== "manual"),
    },
    roles: config.roles.map((role) => ({
      id: role.id,
      name: role.display_name ?? role.id,
      ...(role.model ? { model: role.model } : {}),
      interface: role.interface,
      skills: role.capabilities,
      allowedPeers: role.allowed_peers,
      wakeMode: role.wake?.mode ?? "manual",
    })),
  };
}
