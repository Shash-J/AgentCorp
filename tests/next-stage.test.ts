import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentCorpBroker } from "../src/broker.js";
import { parseOrgConfig } from "../src/config.js";
import { AgentCorpDatabase } from "../src/database.js";
import { OutboxRunner, type WakeAdapter } from "../src/runner.js";
import {
  ORG_TEMPLATES,
  buildAgentCard,
  generateClientSetup,
  writeWorkspaceMcpConfig,
  type SetupClientKind,
} from "../src/setup.js";
import { OrgConfigSchema } from "../src/types.js";

describe("Next-Stage Developer Ergonomics, Setup & Autonomous Wake Outbox", () => {
  const tempDirs: string[] = [];
  const dbs: AgentCorpDatabase[] = [];

  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "agentcorp-next-"));
    tempDirs.push(dir);
    return dir;
  }

  it("validates all starter org templates (pair, trio, solo)", () => {
    for (const [name, raw] of Object.entries(ORG_TEMPLATES)) {
      const parsed = parseOrgConfig(raw);
      expect(parsed.roles.length, `template ${name} roles`).toBeGreaterThanOrEqual(2);
    }
  });

  it("generates MCP setup configs across all supported clients and merges workspace JSON safely", () => {
    const dir = makeTempDir();
    const orgPath = join(dir, "org.toml");
    writeFileSync(orgPath, ORG_TEMPLATES.trio, "utf8");
    const config = parseOrgConfig(ORG_TEMPLATES.trio);

    const clients: SetupClientKind[] = [
      "claude-desktop",
      "claude-code",
      "cursor",
      "codex",
      "antigravity",
      "vscode",
      "generic",
    ];
    for (const client of clients) {
      const out = generateClientSetup({ config, configPath: orgPath, client, role: "reviewer" });
      expect(out.role).toBe("reviewer");
      expect(out.standingInstructions).toContain("get_work_queue");
      expect(out.standingInstructions).toContain("reviewer");
      if (client === "codex") {
        expect(out.format).toBe("toml");
        expect(out.snippet).toContain("[mcp_servers.agentcorp-reviewer]");
      } else {
        expect(out.format).toBe("json");
        expect(JSON.parse(out.snippet)).toBeTruthy();
      }
    }

    const cursorPath = join(dir, ".cursor", "mcp.json");
    writeWorkspaceMcpConfig(
      {
        ...generateClientSetup({ config, configPath: orgPath, client: "cursor", role: "architect" }),
      },
      cursorPath,
    );
    // Merge a second server without losing existing entries
    const existing = JSON.parse(readFileSync(cursorPath, "utf8")) as { mcpServers: Record<string, unknown> };
    existing.mcpServers["other-server"] = { command: "echo", args: ["hi"] };
    writeFileSync(cursorPath, JSON.stringify(existing, null, 2), "utf8");

    const devSetup = generateClientSetup({ config, configPath: orgPath, client: "cursor", role: "developer" });
    writeWorkspaceMcpConfig(devSetup, cursorPath);

    const merged = JSON.parse(readFileSync(cursorPath, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(merged.mcpServers)).toEqual(
      expect.arrayContaining(["agentcorp-architect", "other-server", "agentcorp-developer"]),
    );

    const card = buildAgentCard(config, "http://127.0.0.1:4123");
    expect(card.roles.map((r) => r.id)).toEqual(["architect", "developer", "reviewer"]);
    expect(card.capabilities.approvalGating).toBe(true);
  });

  it("atomically enqueues outbox events on proposal approval and dispatches via WebhookWakeAdapter", async () => {
    const received: Array<{ eventType: string; targetRole: string; taskId: string | null }> = [];
    const webhookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          eventType: string;
          targetRole: string;
          taskId: string | null;
        });
        res.statusCode = 200;
        res.end("ok");
      });
    });
    await new Promise<void>((resolvePromise) => webhookServer.listen(0, "127.0.0.1", resolvePromise));
    const addr = webhookServer.address() as { port: number };
    const webhookUrl = `http://127.0.0.1:${addr.port}/wake`;

    try {
      const db = new AgentCorpDatabase(":memory:");
      dbs.push(db);
      const config = OrgConfigSchema.parse({
        company: { name: "Wake Test" },
        roles: [
          {
            id: "architect",
            interface: "mcp",
            capabilities: ["propose_plan"],
            allowed_peers: ["developer"],
            artifact_visibility: ["architect", "developer"],
          },
          {
            id: "developer",
            interface: "mcp",
            capabilities: ["write_code"],
            allowed_peers: ["architect"],
            artifact_visibility: ["architect", "developer"],
            wake: {
              mode: "webhook",
              url: webhookUrl,
              timeout_ms: 2000,
              events: ["proposal_approved"],
            },
          },
        ],
        policies: [
          { id: "gate-prop", subject: "message", message_type: "proposal", priority: 200, action: "require_human" },
        ],
      });

      const broker = new AgentCorpBroker(config, db);
      const task = broker.createTask("architect", { title: "Auto-wake task", assignedTo: "developer" });
      broker.sendMessage("architect", {
        toRole: "developer",
        type: "proposal",
        taskId: task.taskId,
        payload: { goal: "Ship it" },
      });

      // Before approval: outbox is empty
      expect(broker.listOutbox()).toHaveLength(0);

      const [approval] = broker.listPendingApprovals();
      broker.approve(approval!.approvalId);

      // Approval atomically enqueues outbox item
      const pending = broker.listOutbox("pending");
      expect(pending).toHaveLength(1);
      expect(pending[0]!.eventType).toBe("proposal_approved");
      expect(pending[0]!.targetRole).toBe("developer");

      // Pause prevents claiming
      broker.pauseRunner("maintenance");
      const runner = new OutboxRunner(broker, { brokerUrl: "http://127.0.0.1:9999" });
      const pausedTick = await runner.tick();
      expect(pausedTick.paused).toBe(true);
      expect(pausedTick.claimed).toBe(0);

      // Resume and tick dispatches webhook
      broker.resumeRunner();
      const tickRes = await runner.tick();
      expect(tickRes).toEqual({ paused: false, claimed: 1, completed: 1, failed: 0 });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        eventType: "proposal_approved",
        targetRole: "developer",
        taskId: task.taskId,
      });
      expect(broker.listOutbox("completed")).toHaveLength(1);
    } finally {
      await new Promise<void>((resolvePromise) => webhookServer.close(() => resolvePromise()));
    }
  });

  it("enforces bounded retries and circuit breaker on failing wake adapters", async () => {
    const db = new AgentCorpDatabase(":memory:");
    dbs.push(db);
    const config = OrgConfigSchema.parse({
      company: { name: "Retry Test" },
      roles: [
        {
          id: "architect",
          interface: "mcp",
          capabilities: ["propose_plan"],
          allowed_peers: ["developer"],
          artifact_visibility: "all",
        },
        {
          id: "developer",
          interface: "mcp",
          capabilities: ["write_code"],
          allowed_peers: ["architect"],
          artifact_visibility: "all",
          wake: {
            mode: "webhook",
            url: "http://127.0.0.1:1/unreachable",
            events: ["message_delivered"],
          },
        },
      ],
      policies: [
        { id: "allow-msg", subject: "message", message_type: "report", priority: 100, action: "auto_approve" },
      ],
    });

    let clockMs = Date.parse("2026-11-26T00:00:00.000Z");
    const broker = new AgentCorpBroker(config, db, { now: () => new Date(clockMs) });
    broker.sendMessage("architect", { toRole: "developer", type: "report", payload: { ok: true } });

    const failingAdapter: WakeAdapter = {
      mode: "webhook",
      async dispatch() {
        throw new Error("Simulated transport failure");
      },
    };
    const runner = new OutboxRunner(broker, {
      adapters: { webhook: failingAdapter },
      now: () => new Date(clockMs),
    });

    // Exhaust max_attempts = 5
    for (let i = 0; i < 5; i++) {
      const tick = await runner.tick();
      expect(tick.claimed).toBe(1);
      expect(tick.failed).toBe(1);
      clockMs += 120_000;
    }

    const failedItems = broker.listOutbox("failed");
    expect(failedItems).toHaveLength(1);
    expect(failedItems[0]!.attempts).toBe(5);
    expect(failedItems[0]!.lastError).toContain("Simulated transport failure");

    // Circuit breaker: subsequent ticks do not claim permanently failed item
    const postTick = await runner.tick();
    expect(postTick.claimed).toBe(0);
  });

  it("supports project-scoped CLI commands via --config from any working directory", () => {
    const projectDir = makeTempDir();
    const otherCwd = makeTempDir();
    const cliPath = resolve("dist/cli.js");
    if (!existsSync(cliPath)) {
      execFileSync("npm", ["run", "build"], { cwd: resolve("."), stdio: "pipe", shell: true });
    }
    const configPath = join(projectDir, "org.toml");

    const initOut = execFileSync(
      process.execPath,
      [cliPath, "--config", configPath, "init", "--template", "trio"],
      { cwd: otherCwd, encoding: "utf8" },
    );
    expect(initOut).toContain('"template": "trio"');
    expect(existsSync(join(projectDir, ".agentcorp", "credentials.json"))).toBe(true);
    expect(existsSync(join(otherCwd, ".agentcorp"))).toBe(false);

    const setupOut = execFileSync(
      process.execPath,
      [cliPath, "--config", configPath, "setup", "--client", "claude-code", "--role", "developer", "--write", "--json"],
      { cwd: otherCwd, encoding: "utf8" },
    );
    const parsedSetup = JSON.parse(setupOut) as { writtenPath: string; role: string };
    expect(parsedSetup.role).toBe("developer");
    expect(existsSync(join(projectDir, ".mcp.json"))).toBe(true);

    const doctorOut = execFileSync(
      process.execPath,
      [cliPath, "--config", configPath, "doctor"],
      { cwd: otherCwd, encoding: "utf8" },
    );
    const doctor = JSON.parse(doctorOut) as { status: string; checks: Array<{ name: string; status: string }> };
    expect(doctor.status).not.toBe("error");
    expect(doctor.checks.find((c) => c.name === "credentials")?.status).toBe("ok");
  }, 20000);
});
