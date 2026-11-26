# AgentCorp build roadmap

This roadmap turns the v0.1 design specification into small, independently
releasable vertical slices. Security and interoperability gates are release
criteria, not follow-up polish.

## Milestone 0 — repository foundation (complete)

- Publishable TypeScript package and global CLI shape
- Strict configuration validation for roles and role graphs
- Transactional SQLite schema
- Broker domain API for tasks, messages, approvals, policies, and artifacts
- Role-bound stdio MCP server
- Human approval CLI
- Core behavior tests and open-source contribution files

## Milestone 1 — central local broker (complete)

Goal: match the design spec's single-writer topology without losing the easy
stdio integration.

- Long-lived broker daemon over MCP Streamable HTTP
- Thin role-bound stdio adapter for hosts that only spawn local commands
- Per-role credentials stored outside `org.toml`
- Admin credential and separate approval endpoints
- Database migrations with schema version enforcement
- Graceful shutdown, health check, structured logs, and audit export
- End-to-end MCP client tests using two simultaneous role connections

Exit criteria met: agents cannot access the database directly through the
AgentCorp package path; two real MCP clients exchange an approved message
through one broker process; restart preserves all state.

## Milestone 2 — seamless human console (complete)

Goal: provide developer-first human oversight with terminal-native workflows
and a real-time dark glassmorphic web dashboard.

- Real-time event-driven broker domain events (`EventEmitter` over mutations)
- Long-lived Server-Sent Events stream (`GET /api/events`) with live push updates
- Terminal-native console (`agentcorp console`) and interactive review loop (`agentcorp review`, `agentcorp approvals review`)
- Single-page dark glassmorphic web dashboard (`/console`) with no external framework dependencies
- Side-by-side JSON diff viewer & payload editor with live validation
- Role inboxes, task threads, artifact viewer, and runtime policy toggle controls
- Prioritized per-role work queue and idempotent approved-handoff acceptance
- Approval-bound assignment visibility so agents cannot act on proposed work early
- Zero extra runtime dependencies, preserving ultra-fast startup

Exit criteria met: A user can operate, monitor, and sign off multi-agent workflows
either completely inside their terminal or via an intuitive live web dashboard without raw SQL.

## Milestone 2.5 — bounded storage, self-healing sessions & observability (complete)

Goal: ensure bounded memory and disk usage, auto-recovering stdio adapters, and complete operational transparency.

- Hard memory & disk bounds: 2 MB HTTP body, 1 MB message payload, 5 MB artifact content, configurable 64 KB audit payload budget
- Opaque cursor pagination across tasks, messages, inboxes, artifacts, and approvals
- Safe history pruning (`agentcorp prune`) with dry-run simulation, foreign-key reply chain detachment, and SQLite WAL compaction (`agentcorp compact`)
- Resilient Stdio MCP Proxy with auto-reconnection and bounded exponential backoff across daemon crashes/restarts
- Cross-process startup locking with active PID checking and stale lock recovery
- Working directory isolation automatically deriving project-scoped runtime paths from `org.toml`
- Mutation idempotency keys (`idempotency_key`) and operation lookup (`get_operation`) guaranteeing zero duplicate mutations
- Role presence tracking (`online`, `idle`, `offline`) and activity freshness telemetry (`fresh`, `idle`, `stale`) across `get_work_queue`, `/health`, and Web Console
- Bounded rotating daemon logs (`.agentcorp/daemon.log`, 5 MB max with 3 backups) and crash forensics (`.agentcorp/crash.log`)
- Diagnostic tool `agentcorp doctor` for comprehensive subsystem verification
- Audit export explicit semantics distinguishing row-limit truncation from field-level clipping

Exit criteria met: Chaos E2E kills daemon mid-session and proves same client recovery, durable state, zero duplicate mutation, bounded logs, clean package smoke test outside checkout, and verified doctor diagnostics.

## Release Candidate 0.1.0-alpha.1 (complete)

Goal: deliver a reproducible, high-standard open-source developer preview release candidate.

- Cross-platform GitHub CI across Ubuntu, Windows, and macOS on supported Node 22 and 24 releases
- Outside-checkout temporary-install package smoke test leaving zero workspace debris
- Curated npm package manifest (< 200 KB packed) retaining declarations, source maps, console assets, and docs while excluding binary images and internal design specs
- Open source community templates (Contributor Covenant Code of Conduct, GitHub Issue & PR templates)
- Complete maintainer release guide (`docs/RELEASING.md`) separating automated checks from maintainer-owned npm publishing
- Beginner setup and first-workflow guide plus a public dogfooding report
- Strict typechecking for production and test sources with a production-only build configuration
- Package-boundary regression assertions for the npm tarball

## Milestone 3 — adapters, developer ergonomics, and interoperability (in progress)

Completed in `0.2.0` foundation:
- Zero-friction setup generator (`agentcorp setup --client <...> --role <...> [--write]`) for Codex, Antigravity, Claude Desktop, Claude Code, Cursor, VS Code, and generic MCP hosts, plus `init --template <pair|trio|solo>`
- Operator productivity CLI: `agentcorp queue`, `agentcorp tasks`, `agentcorp watch` (live SSE stream), `agentcorp card`, and project-scoped `--config` path derivation across all CLI & `doctor` commands
- MCP Resources (`agentcorp://role/self`, `agentcorp://work-queue`) and MCP Prompts (`work-loop`, `handoff-report`) proxied over stdio and HTTP
- A2A-compatible Agent Card export (`/.well-known/agent-card.json` and `/api/agent-card`)
- HTTP artifact content download/streaming (`GET /api/artifacts/:id/content`) with `ETag` and `X-Content-Hash`
- Transactional work-dispatch outbox (`dispatch_outbox`, migration v8), global runner kill switch (`runner_controls`), lease-based `OutboxRunner` with bounded exponential backoff & circuit breaker, and `webhook` / `command` wake adapters (`agentcorp runner ...`, `agentcorp start --with-runner`)
- Upgraded Web Console with seamless `#token=` auth, policy rule creator modal, task creator modal, artifact viewer/download modal, live presence SSE refresh, and cross-tab search

Remaining for Milestone 3 exit:
- Pluggable policy match dimensions (e.g., payload fields, capability tags, custom predicates)
- OpenTelemetry traces and metrics (`/metrics` + OTLP export)
- Full A2A task/message bridge endpoint and host-tested three-vendor workflow verification

Exit criteria: three vendor-distinct agents complete the same workflow without
custom broker code.

## Milestone 4 — stable public release

- Threat model and independent security review
- Protocol conformance suite
- Backward-compatible database and API migration policy
- Signed releases, SBOM, provenance, and automated npm publishing
- Performance tests for concurrent roles and large task histories
- `1.0.0` API stability commitment

## Decisions to resolve before v0.2

1. Authentication: local bearer tokens versus OS-bound credentials.
2. Transport: HTTP-only daemon versus HTTP plus a local socket.
3. Package identity: retain `agentcorp-broker` or publish under an owned npm
   scope. The unscoped `agentcorp` package is already occupied.
4. Task model: retain separate task/message records until A2A adapter work
   produces evidence that unification reduces complexity.
5. Artifact storage: maximum inline content size and URI scheme allowlist.
