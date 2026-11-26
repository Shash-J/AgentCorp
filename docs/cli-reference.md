# CLI Reference Manual

AgentCorp provides a comprehensive CLI for daemon management, role-bound stdio proxying, policy administration, and terminal-native human oversight.

---

## Global Options

All commands accept the following global flags:

* `--config <path>`: Path to organization configuration file (default: `org.toml`).
* `--db <path>`: Path to SQLite broker database (default: `.agentcorp/agentcorp.db`).
* `--credentials <path>`: Optional credentials-file override. By default, AgentCorp uses `.agentcorp/credentials.json` beside the selected configuration.

---

## 1. Setup & Daemon Lifecycle

### `agentcorp init`
Creates a starter `org.toml` and initializes credentials under `.agentcorp/credentials.json`.

* **Options**:
  * `--force`: Overwrite existing files.
  * `--template <name>`: Starter organization template (`pair`, `trio`, or `solo`; default: `pair`).

### `agentcorp setup`
Generates host-specific MCP configuration snippets and tailored standing role instructions.

* **Options**:
  * `--client <client>` *(required)*: `claude-desktop`, `claude-code`, `cursor`, `codex`, `antigravity`, `vscode`, or `generic`.
  * `--role <id>` *(required)*: Role identity from `org.toml`.
  * `--write`: Merge into workspace config (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`).
  * `--out <path>`: Merge/write JSON config to a specific file path.
  * `--binary`: Emit `agentcorp` binary command instead of `node <dist/cli.js>`.
  * `--json`: Output structured JSON.

### `agentcorp validate`
Validates `org.toml` syntax, role graphs, peer connectivity, and policy schemas.

### `agentcorp start`
Starts the central broker daemon hosting Streamable HTTP MCP (`/mcp`), Admin REST API (`/api/*`), Agent Card (`/.well-known/agent-card.json`), and real-time SSE (`/api/events`).

* **Options**:
  * `--port <number>`: HTTP port to listen on. The default `0` asks the operating system for an available local port and records the selection in `.agentcorp/daemon.json`.
  * `--host <string>`: Host address to bind to (default: `127.0.0.1`).
  * `--daemon`: Runs detached in the background.
  * `--daemon-file <path>`: Overrides the daemon control-file location.
  * `--with-runner`: Enables the background outbox wake runner for roles with `wake.mode` configured.

### `agentcorp stop`
Sends a graceful termination signal (`SIGTERM`) to the running background daemon.

### `agentcorp status`
Checks whether the central broker daemon is running, healthy, and reports active roles and uptime.

The daemon health response includes its live process ID and start time. If the
local control file is stale, `status` repairs it from that live identity. The
`stop` command refuses to signal an unreachable or unverifiable PID, preventing
an old control file from terminating an unrelated process.

---

## 2. Human Oversight & Console

### `agentcorp console`
Launches the human oversight console.

* **Default**: Renders the terminal-native ANSI status summary and queues pending approvals for interactive review.
* **Options**:
  * `--browser`, `--web`: Opens the dark glassmorphic web dashboard in your default browser.

### `agentcorp review`
Top-level alias for `agentcorp approvals review`. Directly launches the interactive terminal keyboard sign-off loop (`[a]`, `[e]`, `[r]`, `[s]`, `[q]`).

### `agentcorp approvals list`
Outputs all pending approvals in structured JSON.

### `agentcorp approvals approve <approval-id>`
Signs off on a pending approval.

* **Options**:
  * `--note <text>`: Reviewer decision note.
  * `--payload <json>`: Edited message payload as JSON (delivering modified content).

### `agentcorp approvals reject <approval-id>`
Rejects a pending approval.

* **Options**:
  * `--note <text>`: Rejection reason or feedback for the agent.

---

## 3. Runtime Policies

### `agentcorp policies list`
Lists all active and disabled runtime policies.

### `agentcorp policies set <json>`
Creates or updates a policy rule from a JSON definition.

### `agentcorp policies enable <policy-id>`
Enables a disabled policy rule.

### `agentcorp policies disable <policy-id>`
Disables a policy rule without deleting its audit history.

---

## 4. MCP Stdio Proxy

### `agentcorp mcp --role <role-id>`
Runs a role-bound stdio MCP server for agent hosts that only spawn local commands (e.g. Antigravity IDE, Codex, Claude Code, Cursor).

* **Options**:
  * `--role <id>` *(required)*: Role identity to bind to this process.
  * `--no-spawn`: Disables automatic background spawning of the daemon if not running.
  * `--daemon-url <url>`: Explicit daemon URL to connect to.

---

## 5. Audit & Compliance

### `agentcorp audit export`
Generates human-readable Markdown (`coord/audit.md`) and structured JSON (`coord/audit.json`) snapshots of broker state for operational review. These files are ignored by default because they can contain project conversation metadata; store or share them only after review.

* **Options**:
  * `--out <dir>`: Output directory (default: `coord`).
  * `--limit <number>`: Limit the number of exported items per category (most recent).
  * `--since <iso-date>`: Only include records created or updated since the specified ISO timestamp.

---

## 6. Storage Maintenance & Bounding

### `agentcorp prune`
Prunes terminal, resolved history (completed/failed/cancelled tasks, associated messages, events, and resolved approvals) older than a specified retention threshold. Active tasks and pending approvals are always preserved.

* **Options**:
  * `--older-than <days>`: Age threshold in days for terminal records to prune (default: `30`).
  * With no execution flag, reports the count of eligible records without modifying or deleting database rows (safe default).
  * `--execute`: Performs the deletion described by the preview.
  * `--delete-artifacts`: Deletes associated artifacts instead of detaching them.
  * `--compact`: Automatically runs a SQLite WAL checkpoint (`TRUNCATE`) and `VACUUM` after successful pruning.

### `agentcorp compact`
Executes an immediate SQLite WAL checkpoint (`PRAGMA wal_checkpoint(TRUNCATE)`) and compaction (`VACUUM`) to reclaim disk space from pruned records and truncate write-ahead logs.

---

## 7. Developer Inspection, Agent Card & Wake Runner

* `agentcorp queue <role-id>`: Inspect a role's prioritized work queue without modifying role presence.
* `agentcorp tasks list`: List all tasks.
* `agentcorp tasks create --title <text> [--description <text>] [--assigned-to <role>] [--by <role>]`: Create a coordinated task from the CLI.
* `agentcorp tasks thread <task-id>`: View all messages in a task thread.
* `agentcorp watch [--json]`: Stream live broker domain events over SSE in the terminal.
* `agentcorp card [--url <base-url>]`: Export the A2A-compatible Agent Card JSON.
* `agentcorp runner status|pause|resume|tick|outbox`: Inspect and control the transactional wake outbox and runner kill switch.
