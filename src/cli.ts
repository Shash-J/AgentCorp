#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { stdin as input, stdout as outputStream } from "node:process";
import { createInterface } from "node:readline/promises";
import { Command } from "commander";
import { exportAuditTrail } from "./audit.js";
import { AgentCorpBroker } from "./broker.js";
import { loadOrgConfig } from "./config.js";
import { ensureCredentials, loadCredentials } from "./credentials.js";
import { AgentCorpDatabase } from "./database.js";
import { recordCrashDiagnostics, RotatingLogger, runDoctor, sanitizeBrokerEventForLog } from "./diagnostics.js";
import { AgentCorpError } from "./errors.js";
import { OutboxRunner } from "./runner.js";
import { AgentCorpServer, readDaemonInfo, type DaemonInfo } from "./server.js";
import {
  ORG_TEMPLATES,
  buildAgentCard,
  generateClientSetup,
  writeWorkspaceMcpConfig,
  type OrgTemplateName,
  type SetupClientKind,
} from "./setup.js";
import { ensureDaemonRunning, isDaemonHealthy, resolveDefaultPath, runStdioAdapter } from "./stdio-adapter.js";
import { AgentCorpTui } from "./tui.js";
import type { InitialPolicy, OutboxStatus, PendingApproval, PolicyRule } from "./types.js";

process.on("uncaughtException", (error) => {
  recordCrashDiagnostics(".agentcorp/crash.log", error, {
    args: process.argv,
    cwd: process.cwd(),
  });
  console.error("Fatal uncaught exception recorded in .agentcorp/crash.log");
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  recordCrashDiagnostics(".agentcorp/crash.log", reason, {
    args: process.argv,
    cwd: process.cwd(),
  });
  console.error("Fatal unhandled rejection recorded in .agentcorp/crash.log");
  process.exit(1);
});

interface GlobalOptions {
  config: string;
  db: string;
  credentials?: string | undefined;
}

interface ResolvedProjectPaths {
  configPath: string;
  dbPath: string;
  credentialsPath: string;
  daemonFilePath: string;
}

function resolveProjectPaths(options: GlobalOptions): ResolvedProjectPaths {
  const configSource = program.getOptionValueSource("config");
  const dbSource = program.getOptionValueSource("db");
  const configPath = resolve(options.config);
  const pathOpts = {
    configPath: configSource === "cli" || dbSource !== "cli" ? options.config : undefined,
    dbPath: dbSource === "cli" ? options.db : undefined,
  };
  const dbPath = dbSource === "cli"
    ? resolve(options.db)
    : resolveDefaultPath(pathOpts, "agentcorp.db");
  const credentialsPath = options.credentials
    ? resolve(options.credentials)
    : resolveDefaultPath(pathOpts, "credentials.json");
  const daemonFilePath = resolveDefaultPath(pathOpts, "daemon.json");
  return { configPath, dbPath, credentialsPath, daemonFilePath };
}

function output(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

interface DaemonHealth {
  status: "ok";
  pid: number;
  startedAt: string;
  [key: string]: unknown;
}

async function refreshDaemonInfo(
  recorded: DaemonInfo,
  daemonFilePath: string,
): Promise<{ info: DaemonInfo; health: DaemonHealth; controlFileRepaired: boolean } | null> {
  try {
    const res = await fetch(`${recorded.url}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const health = await res.json() as DaemonHealth;
    if (health.status !== "ok" || !Number.isInteger(health.pid) || !health.startedAt) return null;
    const info = { ...recorded, pid: health.pid, startedAt: health.startedAt };
    const changed = info.pid !== recorded.pid || info.startedAt !== recorded.startedAt;
    let controlFileRepaired = false;
    if (changed) {
      try {
        writeFileSync(daemonFilePath, JSON.stringify(info, null, 2), "utf8");
        controlFileRepaired = true;
      } catch {
        // Health remains authoritative even if the local control file cannot be repaired.
      }
    }
    return { info, health, controlFileRepaired };
  } catch {
    return null;
  }
}

async function resolveDaemonInfo(
  options?: GlobalOptions,
  explicitUrl?: string,
  explicitDaemonFile?: string,
): Promise<{ info: DaemonInfo; health: DaemonHealth; controlFileRepaired: boolean } | null> {
  const daemonFilePath = explicitDaemonFile
    ? resolve(explicitDaemonFile)
    : options
      ? resolveProjectPaths(options).daemonFilePath
      : resolve(".agentcorp/daemon.json");
  const recorded = readDaemonInfo(daemonFilePath);
  if (recorded) {
    const refreshed = await refreshDaemonInfo(recorded, daemonFilePath);
    if (refreshed) return refreshed;
  }
  if (!explicitUrl) return null;
  try {
    const res = await fetch(`${explicitUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const health = (await res.json()) as DaemonHealth;
    if (health.status !== "ok" || !Number.isInteger(health.pid) || !health.startedAt) return null;
    const parsed = new URL(explicitUrl);
    const info: DaemonInfo = {
      pid: health.pid,
      port: Number(parsed.port || 54321),
      host: parsed.hostname,
      url: explicitUrl,
      startedAt: health.startedAt,
    };
    let controlFileRepaired = false;
    try {
      writeFileSync(daemonFilePath, JSON.stringify(info, null, 2), "utf8");
      controlFileRepaired = true;
    } catch {
      // Best effort
    }
    return { info, health, controlFileRepaired };
  } catch {
    return null;
  }
}

function openBroker(options: GlobalOptions): { broker: AgentCorpBroker; db: AgentCorpDatabase } {
  const paths = resolveProjectPaths(options);
  const config = loadOrgConfig(paths.configPath);
  const db = new AgentCorpDatabase(paths.dbPath, {
    ...(config.limits?.default_page_size !== undefined ? { defaultPageSize: config.limits.default_page_size } : {}),
    ...(config.limits?.max_page_size !== undefined ? { maxPageSize: config.limits.max_page_size } : {}),
  });
  return { broker: new AgentCorpBroker(config, db), db };
}

async function getAdminClient(options: GlobalOptions) {
  const paths = resolveProjectPaths(options);
  const live = await resolveDaemonInfo(options);
  if (live) {
    const creds = loadCredentials(paths.credentialsPath);
    const adminToken = creds?.adminToken;
    if (adminToken) {
      const headers = {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      };
      return {
        isDaemon: true,
        daemonUrl: live.info.url,
        adminToken,
        listApprovals: async () =>
          (await (await fetch(`${live.info.url}/api/approvals`, { headers })).json()) as PendingApproval[],
        approve: async (id: string, note?: string, payload?: unknown) =>
          await (
            await fetch(`${live.info.url}/api/approvals/${id}/approve`, {
              method: "POST",
              headers,
              body: JSON.stringify({ note, payload }),
            })
          ).json(),
        reject: async (id: string, note?: string) =>
          await (
            await fetch(`${live.info.url}/api/approvals/${id}/reject`, {
              method: "POST",
              headers,
              body: JSON.stringify({ note }),
            })
          ).json(),
        listPolicies: async () =>
          (await (await fetch(`${live.info.url}/api/policies`, { headers })).json()) as PolicyRule[],
        savePolicy: async (rule: unknown) =>
          await (
            await fetch(`${live.info.url}/api/policies`, {
              method: "POST",
              headers,
              body: JSON.stringify(rule),
            })
          ).json(),
        setPolicyEnabled: async (id: string, enabled: boolean) =>
          await (
            await fetch(`${live.info.url}/api/policies/${id}/${enabled ? "enable" : "disable"}`, {
              method: "POST",
              headers,
            })
          ).json(),
        listTasks: async () =>
          await (await fetch(`${live.info.url}/api/tasks`, { headers })).json(),
        createTask: async (body: { title: string; description?: string; assignedTo?: string; createdBy?: string }) =>
          await (
            await fetch(`${live.info.url}/api/tasks`, {
              method: "POST",
              headers,
              body: JSON.stringify(body),
            })
          ).json(),
        getQueue: async (roleId: string) =>
          await (await fetch(`${live.info.url}/api/queue/${encodeURIComponent(roleId)}`, { headers })).json(),
        runnerStatus: async () =>
          await (await fetch(`${live.info.url}/api/runner/status`, { headers })).json(),
        runnerPause: async (reason?: string) =>
          await (
            await fetch(`${live.info.url}/api/runner/pause`, {
              method: "POST",
              headers,
              body: JSON.stringify({ reason }),
            })
          ).json(),
        runnerResume: async () =>
          await (
            await fetch(`${live.info.url}/api/runner/resume`, {
              method: "POST",
              headers,
            })
          ).json(),
        runnerTick: async () =>
          await (
            await fetch(`${live.info.url}/api/runner/tick`, {
              method: "POST",
              headers,
            })
          ).json(),
        listOutbox: async (status?: OutboxStatus) => {
          const qs = status ? `?status=${encodeURIComponent(status)}` : "";
          return await (await fetch(`${live.info.url}/api/outbox${qs}`, { headers })).json();
        },
        prune: async (olderThanDays: number, dryRun?: boolean, deleteArtifacts?: boolean) =>
          await (
            await fetch(`${live.info.url}/api/maintenance/prune`, {
              method: "POST",
              headers,
              body: JSON.stringify({ olderThanDays, dryRun, deleteArtifacts }),
            })
          ).json(),
        compact: async () =>
          await (
            await fetch(`${live.info.url}/api/maintenance/compact`, {
              method: "POST",
              headers,
            })
          ).json(),
        close: () => {},
      };
    }
  }

  const { broker, db } = openBroker(options);
  return {
    isDaemon: false,
    daemonUrl: undefined as string | undefined,
    adminToken: undefined as string | undefined,
    listApprovals: async () => broker.listPendingApprovals(),
    approve: async (id: string, note?: string, payload?: unknown) => broker.approve(id, note, payload),
    reject: async (id: string, note?: string) => broker.reject(id, note),
    listPolicies: async () => broker.listPolicies(),
    savePolicy: async (rule: unknown) => broker.savePolicy(rule as never),
    setPolicyEnabled: async (id: string, enabled: boolean) => broker.setPolicyEnabled(id, enabled),
    listTasks: async () => broker.database.listAllTasks(),
    createTask: async (body: { title: string; description?: string; assignedTo?: string; createdBy?: string }) =>
      broker.createTask(body.createdBy ?? broker.config.roles[0]?.id ?? "architect", {
        title: body.title,
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.assignedTo !== undefined ? { assignedTo: body.assignedTo } : {}),
      }),
    getQueue: async (roleId: string) => broker.getWorkQueue(roleId, { touchPresence: false }),
    runnerStatus: async () => ({
      enabled: false,
      ...broker.getRunnerControl(),
      pendingOutbox: broker.listOutbox("pending").length,
      leasedOutbox: broker.listOutbox("leased").length,
      failedOutbox: broker.listOutbox("failed").length,
    }),
    runnerPause: async (reason?: string) => broker.pauseRunner(reason),
    runnerResume: async () => broker.resumeRunner(),
    runnerTick: async () => new OutboxRunner(broker).tick(),
    listOutbox: async (status?: OutboxStatus) => broker.listOutbox(status),
    prune: async (olderThanDays: number, dryRun?: boolean, deleteArtifacts?: boolean) =>
      broker.prune({ olderThanDays, dryRun, deleteArtifacts }),
    compact: async () =>
      broker.checkpointAndCompact(),
    close: () => db.close(),
  };
}

function openInBrowser(url: string): void {
  const plat = process.platform;
  try {
    if (plat === "win32") {
      spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (plat === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // Best-effort browser launch
  }
}

async function getTui(options: GlobalOptions): Promise<{ tui: AgentCorpTui; close: () => void }> {
  const paths = resolveProjectPaths(options);
  const live = await resolveDaemonInfo(options);
  if (live) {
    const creds = loadCredentials(paths.credentialsPath);
    return {
      tui: new AgentCorpTui({
        daemonUrl: live.info.url,
        adminToken: creds?.adminToken,
      }),
      close: () => {},
    };
  }

  const { broker, db } = openBroker(options);
  return {
    tui: new AgentCorpTui({ broker }),
    close: () => db.close(),
  };
}

const program = new Command()
  .name("agentcorp")
  .description("Coordinate role-based AI agent teams over MCP")
  .version("0.1.0-alpha.1")
  .option("--config <path>", "organization configuration", "org.toml")
  .option("--db <path>", "SQLite broker database", ".agentcorp/agentcorp.db")
  .option("--credentials <path>", "credentials file path");

program
  .command("init")
  .description("Create starter org.toml and initialize credentials")
  .option("--force", "overwrite an existing org.toml")
  .option("--template <name>", "starter organization template (pair, trio, solo)", "pair")
  .action((options: { force?: boolean; template?: string }) => {
    const paths = resolveProjectPaths(program.opts<GlobalOptions>());
    const templateKey = (options.template ?? "pair") as OrgTemplateName;
    if (!Object.prototype.hasOwnProperty.call(ORG_TEMPLATES, templateKey)) {
      throw new AgentCorpError(
        "INVALID_TEMPLATE",
        `Unknown template '${options.template}'. Available templates: ${Object.keys(ORG_TEMPLATES).join(", ")}`,
      );
    }
    if (existsSync(paths.configPath) && !options.force) {
      throw new AgentCorpError("CONFIG_EXISTS", `${paths.configPath} already exists; use --force to replace it`);
    }
    writeFileSync(paths.configPath, ORG_TEMPLATES[templateKey], "utf8");
    const config = loadOrgConfig(paths.configPath);
    const creds = ensureCredentials(config, paths.credentialsPath);
    output({
      created: paths.configPath,
      template: templateKey,
      credentials: paths.credentialsPath,
      roles: Object.keys(creds.roleTokens),
    });
  });

program
  .command("validate")
  .description("Validate org.toml and its role graph")
  .action(() => {
    const paths = resolveProjectPaths(program.opts<GlobalOptions>());
    const config = loadOrgConfig(paths.configPath);
    output({ valid: true, company: config.company.name, roles: config.roles.map((role) => role.id) });
  });

program
  .command("setup")
  .description("Generate MCP host configuration and standing role instructions")
  .requiredOption("--client <client>", "target MCP client (claude-desktop, claude-code, cursor, codex, antigravity, vscode, generic)")
  .requiredOption("--role <id>", "role identity from org.toml")
  .option("--write", "merge generated snippet into workspace config (.mcp.json, .cursor/mcp.json, .vscode/mcp.json)")
  .option("--out <path>", "write/merge generated JSON config to a specific file path")
  .option("--binary", "reference global 'agentcorp' command instead of 'node <dist/cli.js>'")
  .option("--server-name <name>", "custom MCP server entry name")
  .option("--json", "output structured JSON")
  .action((options: {
    client: string;
    role: string;
    write?: boolean;
    out?: string;
    binary?: boolean;
    serverName?: string;
    json?: boolean;
  }) => {
    const validClients = new Set([
      "claude-desktop",
      "claude-code",
      "cursor",
      "codex",
      "antigravity",
      "vscode",
      "generic",
    ]);
    if (!validClients.has(options.client)) {
      throw new AgentCorpError(
        "INVALID_CLIENT",
        `Unknown client '${options.client}'. Supported: ${[...validClients].join(", ")}`,
      );
    }
    const paths = resolveProjectPaths(program.opts<GlobalOptions>());
    const config = loadOrgConfig(paths.configPath);
    const setup = generateClientSetup({
      config,
      configPath: paths.configPath,
      client: options.client as SetupClientKind,
      role: options.role,
      useBinary: options.binary,
      serverName: options.serverName,
    });

    if (options.write || options.out) {
      const target = options.out
        ? resolve(options.out)
        : setup.workspaceRelativePath
          ? resolve(dirname(paths.configPath), setup.workspaceRelativePath)
          : undefined;
      if (!target) {
        throw new AgentCorpError(
          "UNSUPPORTED_WRITE",
          `Client '${options.client}' uses a global config (${setup.targetFileHint}). Pass --out <path> or copy the snippet manually.`,
        );
      }
      setup.writtenPath = writeWorkspaceMcpConfig(setup, target);
    }

    if (options.json) {
      output(setup);
      return;
    }

    console.log(`\nClient:      ${setup.client}`);
    console.log(`Role:        ${setup.role}`);
    console.log(`Config Hint: ${setup.targetFileHint}`);
    if (setup.writtenPath) {
      console.log(`Written To:  ${setup.writtenPath}`);
    }
    console.log(`\n--- MCP Configuration (${setup.format.toUpperCase()}) ---`);
    console.log(setup.snippet);
    console.log(`\n--- Standing Role Instructions ---`);
    console.log(setup.standingInstructions);
    console.log("");
  });

program
  .command("start")
  .description("Start the central local broker daemon")
  .option("--port <number>", "HTTP port to listen on; 0 selects an available port", "0")
  .option("--host <string>", "Host address to bind to", "127.0.0.1")
  .option("--daemon", "Run detached in the background")
  .option("--daemon-file <path>", "path to daemon.json control file")
  .option("--with-runner", "Enable automatic background wake runner for configured roles")
  .action(async (options: { port: string; host: string; daemon?: boolean; daemonFile?: string; withRunner?: boolean }) => {
    const gOpts = program.opts<GlobalOptions>();
    const paths = resolveProjectPaths(gOpts);
    const targetDaemonFile = options.daemonFile ? resolve(options.daemonFile) : paths.daemonFilePath;
    if (options.daemon) {
      const targetUrl = options.port !== "0" ? `http://${options.host}:${options.port}` : undefined;
      const live = await resolveDaemonInfo(gOpts, targetUrl, targetDaemonFile);
      if (live) {
        output({ startedInBackground: false, alreadyRunning: true, ...live.info });
        return;
      }
      const recorded = readDaemonInfo(targetDaemonFile);
      if (recorded && (await isDaemonHealthy(recorded.url))) {
        output({
          startedInBackground: false,
          alreadyRunning: true,
          ...recorded,
          identityVerified: false,
          message: "Daemon is healthy but predates live identity reporting; restart it before relying on PID control",
        });
        return;
      }
      const args = [
        resolve(process.argv[1] ?? "dist/cli.js"),
        "start",
        "--port",
        options.port,
        "--host",
        options.host,
        "--config",
        paths.configPath,
        "--db",
        paths.dbPath,
        "--daemon-file",
        targetDaemonFile,
        "--credentials",
        paths.credentialsPath,
      ];
      if (options.withRunner) {
        args.push("--with-runner");
      }
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: process.env,
      });
      child.unref();
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
        const spawnedLive = await resolveDaemonInfo(gOpts, targetUrl, targetDaemonFile);
        if (spawnedLive) {
          output({ startedInBackground: true, ...spawnedLive.info });
          return;
        }
      }
      throw new AgentCorpError(
        "DAEMON_SPAWN_FAILED",
        `Background daemon process ${child.pid ?? "unknown"} did not become healthy within 6 seconds. ` +
          "Inspect .agentcorp/daemon.log or run 'agentcorp start' without --daemon to see the startup error.",
      );
    }

    const { broker } = openBroker(gOpts);
    const creds = ensureCredentials(broker.config, paths.credentialsPath);
    const server = new AgentCorpServer(broker, creds, {
      port: parseInt(options.port, 10),
      host: options.host,
      daemonFilePath: targetDaemonFile,
      enableRunner: Boolean(options.withRunner),
    });

    const daemonLogDir = dirname(targetDaemonFile);
    const daemonLogger = new RotatingLogger(resolve(daemonLogDir, "daemon.log"));
    daemonLogger.write(`AgentCorp daemon starting on ${options.host}:${options.port} (PID: ${process.pid}, config: ${gOpts.config}, db: ${gOpts.db})`);
    broker.on("event", (evt) => {
      const sanitized = sanitizeBrokerEventForLog(evt);
      daemonLogger.write(`[event:${evt.type}] ${JSON.stringify(sanitized)}`);
    });

    let info: DaemonInfo;
    try {
      info = await server.start();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      daemonLogger.write(`AgentCorp daemon failed to start (PID: ${process.pid}): ${message}`);
      throw error;
    }
    daemonLogger.write(`AgentCorp daemon listening at ${info.url}`);
    console.error(`AgentCorp Daemon started at ${info.url} (PID: ${info.pid})`);
    output({
      status: "running",
      ...info,
      adminToken: creds.adminToken,
      roles: Object.keys(creds.roleTokens),
    });

    const shutdown = async () => {
      console.error("\nShutting down AgentCorp daemon...");
      daemonLogger.write(`AgentCorp daemon shut down cleanly (PID: ${process.pid})`);
      await server.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
  });

program
  .command("stop")
  .description("Stop the running central local broker daemon")
  .action(async () => {
    const gOpts = program.opts<GlobalOptions>();
    const paths = resolveProjectPaths(gOpts);
    const live = await resolveDaemonInfo(gOpts);
    if (!live) {
      const info = readDaemonInfo(paths.daemonFilePath);
      const healthyLegacyDaemon = info ? await isDaemonHealthy(info.url) : false;
      output({
        stopped: false,
        message: healthyLegacyDaemon
          ? "Daemon is healthy but does not report a verifiable PID; refusing unsafe process termination"
          : "No running daemon recorded",
        recordedPid: info?.pid,
      });
      return;
    }
    try {
      process.kill(live.info.pid, "SIGTERM");
      output({ stopped: true, pid: live.info.pid, controlFileRepaired: live.controlFileRepaired });
    } catch (err) {
      output({ stopped: false, message: String(err) });
    }
  });

program
  .command("status")
  .description("Check daemon status and health")
  .action(async () => {
    const gOpts = program.opts<GlobalOptions>();
    const paths = resolveProjectPaths(gOpts);
    const live = await resolveDaemonInfo(gOpts);
    if (!live) {
      const info = readDaemonInfo(paths.daemonFilePath);
      const healthyLegacyDaemon = info ? await isDaemonHealthy(info.url) : false;
      output({
        status: healthyLegacyDaemon ? "running" : "stopped",
        ...(info ?? {}),
        identityVerified: false,
      });
      return;
    }
    output({
      status: "running",
      ...live.info,
      health: live.health,
      controlFileRepaired: live.controlFileRepaired,
    });
  });

program
  .command("doctor")
  .description("Perform comprehensive self-healing and observability diagnostics")
  .action(async () => {
    const paths = resolveProjectPaths(program.opts<GlobalOptions>());
    const report = await runDoctor({
      configPath: paths.configPath,
      dbPath: paths.dbPath,
      credentialsPath: paths.credentialsPath,
      daemonFilePath: paths.daemonFilePath,
    });
    output(report);
  });

program
  .command("mcp")
  .description("Run a role-bound AgentCorp MCP server over stdio (proxies to central daemon)")
  .requiredOption("--role <id>", "role identity for this connection")
  .option("--no-spawn", "do not auto-start daemon if it is not running")
  .option("--daemon-url <url>", "explicit daemon URL to connect to")
  .action(async (options: { role: string; spawn?: boolean; daemonUrl?: string }) => {
    const gOpts = program.opts<GlobalOptions>();
    const paths = resolveProjectPaths(gOpts);
    await runStdioAdapter({
      role: options.role,
      configPath: paths.configPath,
      dbPath: paths.dbPath,
      credentialsPath: paths.credentialsPath,
      daemonFilePath: paths.daemonFilePath,
      noSpawn: options.spawn === false,
      daemonUrl: options.daemonUrl,
    });
  });

program
  .command("console")
  .description("Launch terminal-native human console or open web dashboard")
  .option("--browser", "Open the modern web dashboard in your default browser")
  .option("--web", "Alias for --browser")
  .action(async (options: { browser?: boolean; web?: boolean }) => {
    const gOpts = program.opts<GlobalOptions>();
    const paths = resolveProjectPaths(gOpts);
    if (options.browser || options.web) {
      const config = loadOrgConfig(paths.configPath);
      const creds = ensureCredentials(config, paths.credentialsPath);
      const daemon = await ensureDaemonRunning({
        configPath: paths.configPath,
        dbPath: paths.dbPath,
        credentialsPath: paths.credentialsPath,
        daemonFilePath: paths.daemonFilePath,
      });
      const consoleUrl = `${daemon.url}/console#token=${encodeURIComponent(creds.adminToken)}`;
      console.log(`\nOpening Web Dashboard at: ${daemon.url}/console\n`);
      openInBrowser(consoleUrl);
      return;
    }

    const { tui, close } = await getTui(gOpts);
    try {
      const summary = await tui.runDashboard();
      if (summary.pendingCount > 0) {
        const rl = createInterface({ input, output: outputStream });
        try {
          const answer = (await rl.question(" Review pending approvals now? [Y/n] ")).trim().toLowerCase();
          if (answer === "" || answer === "y" || answer === "yes") {
            console.log("");
            await tui.runReview();
          }
        } finally {
          rl.close();
        }
      }
    } finally {
      close();
    }
  });

program
  .command("review")
  .description("Interactive terminal-native approval review (alias for 'agentcorp approvals review')")
  .action(async () => {
    const { tui, close } = await getTui(program.opts<GlobalOptions>());
    try {
      await tui.runReview();
    } finally {
      close();
    }
  });

const approvals = program.command("approvals").description("Human approval console commands");

approvals
  .command("review")
  .description("Interactive terminal-native human approval review loop")
  .action(async () => {
    const { tui, close } = await getTui(program.opts<GlobalOptions>());
    try {
      await tui.runReview();
    } finally {
      close();
    }
  });

approvals
  .command("list")
  .description("List pending approvals")
  .action(async () => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.listApprovals());
    } finally {
      admin.close();
    }
  });

approvals
  .command("approve")
  .description("Approve a pending message or task transition")
  .argument("<approval-id>")
  .option("--note <text>", "decision note")
  .option("--payload <json>", "edited message payload as JSON")
  .action(async (approvalId: string, options: { note?: string; payload?: string }) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      const payload = options.payload === undefined ? undefined : JSON.parse(options.payload) as unknown;
      output(await admin.approve(approvalId, options.note, payload));
    } finally {
      admin.close();
    }
  });

approvals
  .command("reject")
  .description("Reject a pending message or task transition")
  .argument("<approval-id>")
  .option("--note <text>", "decision note")
  .action(async (approvalId: string, options: { note?: string }) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.reject(approvalId, options.note));
    } finally {
      admin.close();
    }
  });

const policies = program.command("policies").description("Manage runtime approval policies");

policies
  .command("list")
  .description("List approval policies")
  .action(async () => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.listPolicies());
    } finally {
      admin.close();
    }
  });

policies
  .command("set")
  .description("Create or replace a policy from a JSON object")
  .argument("<json>", "policy JSON")
  .action(async (raw: string) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.savePolicy(JSON.parse(raw) as InitialPolicy));
    } finally {
      admin.close();
    }
  });

policies
  .command("enable")
  .description("Enable a policy")
  .argument("<policy-id>")
  .action(async (policyId: string) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.setPolicyEnabled(policyId, true));
    } finally {
      admin.close();
    }
  });

policies
  .command("disable")
  .description("Disable a policy without deleting its history")
  .argument("<policy-id>")
  .action(async (policyId: string) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.setPolicyEnabled(policyId, false));
    } finally {
      admin.close();
    }
  });

const audit = program.command("audit").description("Audit export commands");

audit
  .command("export")
  .description("Export human-readable Markdown and JSON audit trail to /coord")
  .option("--out <dir>", "output directory", "coord")
  .option("--limit <number>", "limit exported entries per category")
  .option("--since <iso-date>", "only export entries created/updated since ISO timestamp")
  .action((options: { out: string; limit?: string; since?: string }) => {
    const { broker, db } = openBroker(program.opts<GlobalOptions>());
    try {
      const result = exportAuditTrail(broker, options.out, {
        limit: options.limit ? parseInt(options.limit, 10) : undefined,
        since: options.since,
      });
      output({
        exported: true,
        markdownPath: result.markdownPath,
        jsonPath: result.jsonPath,
      });
    } finally {
      db.close();
    }
  });

program
  .command("prune")
  .description("Prune resolved history older than specified days (defaults to dry-run)")
  .option("--older-than <days>", "age in days of resolved tasks/messages to prune", "30")
  .option("--execute", "perform live deletion (defaults to safe simulation without deleting)")
  .option("--delete-artifacts", "delete associated artifacts instead of detaching them")
  .option("--compact", "run WAL checkpoint and VACUUM after pruning")
  .action(async (options: { olderThan: string; execute?: boolean; deleteArtifacts?: boolean; compact?: boolean }) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      const olderThanDays = parseInt(options.olderThan, 10);
      const dryRun = !options.execute;
      const pruneResult = await admin.prune(olderThanDays, dryRun, options.deleteArtifacts);
      let compactResult: unknown = undefined;
      if (options.compact && !dryRun) {
        compactResult = await admin.compact();
      }
      output({
        ...pruneResult,
        ...(dryRun ? { notice: "Dry run completed safely without deleting data. Pass --execute to delete records." } : {}),
        ...(compactResult ? { compact: compactResult } : {}),
      });
    } finally {
      admin.close();
    }
  });

program
  .command("compact")
  .description("Run SQLite WAL checkpoint (TRUNCATE) and VACUUM to reclaim disk space")
  .action(async () => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.compact());
    } finally {
      admin.close();
    }
  });

program
  .command("queue")
  .description("Inspect a role's prioritized work queue without altering presence")
  .argument("<role-id>", "role ID to inspect")
  .action(async (roleId: string) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.getQueue(roleId));
    } finally {
      admin.close();
    }
  });

const tasksCmd = program.command("tasks").description("Inspect and manage coordinated tasks");

tasksCmd
  .command("list")
  .description("List all tasks")
  .action(async () => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.listTasks());
    } finally {
      admin.close();
    }
  });

tasksCmd
  .command("create")
  .description("Create a task as an operator/initiator role")
  .requiredOption("--title <text>", "task title")
  .option("--description <text>", "task description")
  .option("--assigned-to <role>", "intended assignee role")
  .option("--by <role>", "creating role (defaults to first role in org.toml)")
  .action(async (options: { title: string; description?: string; assignedTo?: string; by?: string }) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.createTask({
        title: options.title,
        ...(options.description !== undefined ? { description: options.description } : {}),
        ...(options.assignedTo !== undefined ? { assignedTo: options.assignedTo } : {}),
        ...(options.by !== undefined ? { createdBy: options.by } : {}),
      }));
    } finally {
      admin.close();
    }
  });

tasksCmd
  .command("thread")
  .description("Print all messages in a task thread")
  .argument("<task-id>", "task ID")
  .action((taskId: string) => {
    const { broker, db } = openBroker(program.opts<GlobalOptions>());
    try {
      const task = broker.database.getTask(taskId);
      if (!task) {
        throw new AgentCorpError("TASK_NOT_FOUND", `Task not found: ${taskId}`);
      }
      const messages = broker.database.listAllMessages().filter((m) => m.taskId === taskId);
      output({ task, messages });
    } finally {
      db.close();
    }
  });

program
  .command("card")
  .description("Export A2A-compatible Agent Card JSON for this organization")
  .option("--url <base-url>", "override advertised base URL")
  .action(async (options: { url?: string }) => {
    const gOpts = program.opts<GlobalOptions>();
    const paths = resolveProjectPaths(gOpts);
    const live = await resolveDaemonInfo(gOpts);
    const config = loadOrgConfig(paths.configPath);
    const baseUrl = options.url ?? live?.info.url ?? "http://127.0.0.1:0";
    output(buildAgentCard(config, baseUrl));
  });

program
  .command("watch")
  .description("Stream live broker domain events over SSE in the terminal")
  .option("--json", "emit raw JSON lines")
  .action(async (options: { json?: boolean }) => {
    const gOpts = program.opts<GlobalOptions>();
    const paths = resolveProjectPaths(gOpts);
    const daemon = await ensureDaemonRunning({
      configPath: paths.configPath,
      dbPath: paths.dbPath,
      credentialsPath: paths.credentialsPath,
      daemonFilePath: paths.daemonFilePath,
    });
    const creds = loadCredentials(paths.credentialsPath);
    if (!creds?.adminToken) {
      throw new AgentCorpError("INVALID_CREDENTIALS", "Admin token not found in credentials.json");
    }

    const controller = new AbortController();
    const stopWatch = () => controller.abort();
    process.once("SIGINT", stopWatch);
    process.once("SIGTERM", stopWatch);

    if (!options.json) {
      console.error(`Watching live AgentCorp events at ${daemon.url}/api/events (Ctrl+C to stop)...`);
    }

    const res = await fetch(`${daemon.url}/api/events`, {
      headers: { Authorization: `Bearer ${creds.adminToken}` },
      signal: controller.signal,
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return null;
      throw err;
    });
    if (!res) return;
    if (!res.ok || !res.body) {
      throw new AgentCorpError("WATCH_FAILED", `Failed to connect to SSE stream: HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          if (!block.trim()) continue;
          let dataLine = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("data:")) dataLine = line.slice(5).trim();
          }
          if (!dataLine) continue;
          if (options.json) {
            process.stdout.write(`${dataLine}\n`);
          } else {
            try {
              const evt = JSON.parse(dataLine) as { type: string; timestamp?: string; data?: unknown };
              const ts = evt.timestamp ?? new Date().toISOString();
              process.stdout.write(`[${ts}] ${evt.type} ${evt.data ? JSON.stringify(evt.data) : ""}\n`);
            } catch {
              process.stdout.write(`${dataLine}\n`);
            }
          }
        }
      }
    } catch {
      // Clean exit on abort
    }
  });

const runnerCmd = program.command("runner").description("Inspect and control wake outbox & runner adapters");

runnerCmd
  .command("status")
  .description("Show outbox runner control state and queue counts")
  .action(async () => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.runnerStatus());
    } finally {
      admin.close();
    }
  });

runnerCmd
  .command("pause")
  .description("Pause all automatic wake dispatches (global kill switch)")
  .option("--reason <text>", "reason for pausing")
  .action(async (options: { reason?: string }) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.runnerPause(options.reason));
    } finally {
      admin.close();
    }
  });

runnerCmd
  .command("resume")
  .description("Resume automatic wake dispatches")
  .action(async () => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.runnerResume());
    } finally {
      admin.close();
    }
  });

runnerCmd
  .command("tick")
  .description("Run one immediate outbox dispatch pass")
  .action(async () => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.runnerTick());
    } finally {
      admin.close();
    }
  });

runnerCmd
  .command("outbox")
  .description("List outbox dispatch records")
  .option("--status <status>", "filter by status (pending, leased, completed, failed, cancelled)")
  .action(async (options: { status?: string }) => {
    const admin = await getAdminClient(program.opts<GlobalOptions>());
    try {
      output(await admin.listOutbox(options.status as OutboxStatus | undefined));
    } finally {
      admin.close();
    }
  });

program.parseAsync().catch((error: unknown) => {
  const code = error instanceof AgentCorpError ? error.code : "UNEXPECTED_ERROR";
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ error: code, message })}\n`);
  process.exitCode = 1;
});
