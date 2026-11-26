import { spawn } from "node:child_process";
import type { AgentCorpBroker } from "./broker.js";
import type { OutboxRecord, RoleDefinition } from "./types.js";

export interface WakeAdapter {
  readonly mode: string;
  dispatch(item: OutboxRecord, role: RoleDefinition, brokerUrl?: string): Promise<void>;
}

export class WebhookWakeAdapter implements WakeAdapter {
  readonly mode = "webhook";

  async dispatch(item: OutboxRecord, role: RoleDefinition, brokerUrl?: string): Promise<void> {
    const wake = role.wake;
    if (!wake?.url) {
      throw new Error(`Role '${role.id}' missing wake.url for webhook dispatch`);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), wake.timeout_ms ?? 5000);
    try {
      const res = await fetch(wake.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(wake.headers ?? {}),
        },
        body: JSON.stringify({
          outboxId: item.outboxId,
          eventType: item.eventType,
          targetRole: item.targetRole,
          taskId: item.taskId,
          messageId: item.messageId,
          payload: item.payload,
          brokerUrl,
          hint: "Call get_work_queue to inspect and accept approved work.",
          timestamp: new Date().toISOString(),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Webhook wake returned HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

export class CommandWakeAdapter implements WakeAdapter {
  readonly mode = "command";

  async dispatch(item: OutboxRecord, role: RoleDefinition, brokerUrl?: string): Promise<void> {
    const wake = role.wake;
    if (!wake?.command || wake.command.length === 0) {
      throw new Error(`Role '${role.id}' missing wake.command for command dispatch`);
    }
    const [executable, ...args] = wake.command;
    const timeoutMs = wake.timeout_ms ?? 5000;

    await new Promise<void>((resolvePromise, reject) => {
      const child = spawn(executable!, args, {
        shell: false,
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          ...process.env,
          AGENTCORP_OUTBOX_ID: item.outboxId,
          AGENTCORP_EVENT: item.eventType,
          AGENTCORP_ROLE: item.targetRole,
          ...(item.taskId ? { AGENTCORP_TASK_ID: item.taskId } : {}),
          ...(item.messageId ? { AGENTCORP_MESSAGE_ID: item.messageId } : {}),
          ...(brokerUrl ? { AGENTCORP_URL: brokerUrl } : {}),
        },
      });

      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderr.length < 1000) stderr += String(chunk);
      });

      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        reject(new Error(`Wake command timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolvePromise();
        } else {
          reject(new Error(`Wake command exited with code ${code}: ${stderr.trim().slice(0, 300)}`));
        }
      });
    });
  }
}

export interface OutboxRunnerOptions {
  leaseOwner?: string;
  leaseDurationMs?: number;
  pollIntervalMs?: number;
  maxBatchSize?: number;
  brokerUrl?: string;
  adapters?: Record<string, WakeAdapter>;
  now?: () => Date;
}

export interface RunnerTickResult {
  paused: boolean;
  claimed: number;
  completed: number;
  failed: number;
}

export class OutboxRunner {
  private readonly broker: AgentCorpBroker;
  private readonly leaseOwner: string;
  private readonly leaseDurationMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly brokerUrl?: string | undefined;
  private readonly adapters: Map<string, WakeAdapter>;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(broker: AgentCorpBroker, options: OutboxRunnerOptions = {}) {
    this.broker = broker;
    this.leaseOwner = options.leaseOwner ?? `runner-${process.pid}`;
    this.leaseDurationMs = options.leaseDurationMs ?? 30000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.maxBatchSize = options.maxBatchSize ?? 10;
    this.brokerUrl = options.brokerUrl;
    this.now = options.now ?? (() => new Date());
    this.adapters = new Map<string, WakeAdapter>([
      ["webhook", new WebhookWakeAdapter()],
      ["command", new CommandWakeAdapter()],
      ...(options.adapters ? Object.entries(options.adapters) : []),
    ]);
  }

  registerAdapter(mode: string, adapter: WakeAdapter): void {
    this.adapters.set(mode, adapter);
  }

  async tick(): Promise<RunnerTickResult> {
    if (this.ticking) {
      return { paused: this.broker.getRunnerControl().paused, claimed: 0, completed: 0, failed: 0 };
    }
    this.ticking = true;
    try {
      const control = this.broker.getRunnerControl();
      if (control.paused) {
        return { paused: true, claimed: 0, completed: 0, failed: 0 };
      }

      let claimed = 0;
      let completed = 0;
      let failed = 0;

      for (let i = 0; i < this.maxBatchSize; i++) {
        const nowDate = this.now();
        const nowIso = nowDate.toISOString();
        const item = this.broker.database.claimNextOutboxItem(this.leaseOwner, this.leaseDurationMs, nowIso);
        if (!item) break;
        claimed++;

        try {
          const role = this.broker.getRole(item.targetRole);
          const mode = role.wake?.mode ?? "manual";
          if (mode === "manual") {
            this.broker.database.completeOutboxItem(item.outboxId, this.now().toISOString());
            completed++;
            continue;
          }
          const adapter = this.adapters.get(mode);
          if (!adapter) {
            throw new Error(`No wake adapter registered for mode '${mode}'`);
          }
          await adapter.dispatch(item, role, this.brokerUrl);
          this.broker.database.completeOutboxItem(item.outboxId, this.now().toISOString());
          completed++;
        } catch (err) {
          failed++;
          const backoffMs = Math.min(60000, 1000 * Math.pow(2, Math.max(0, item.attempts - 1)));
          const failNow = this.now();
          const nextAttemptIso = new Date(failNow.getTime() + backoffMs).toISOString();
          const msg = err instanceof Error ? err.message : String(err);
          this.broker.database.failOutboxItem(item.outboxId, msg, nextAttemptIso, failNow.toISOString());
        }
      }

      return { paused: false, claimed, completed, failed };
    } finally {
      this.ticking = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
