import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { AgentCorpDatabase, encodeCursor, parseLimit, policyFromConfig } from "./database.js";
import { AgentCorpError, invariant } from "./errors.js";
import { evaluatePolicy } from "./policy.js";
import {
  MessageTypeSchema,
  InitialPolicySchema,
  TaskStatusSchema,
  type ArtifactRecord,
  type BrokerLimits,
  type IdempotencyRecord,
  type InitialPolicy,
  type MessageRecord,
  type MessageType,
  type OrgConfig,
  type OutboxRecord,
  type OutboxStatus,
  type PaginatedResult,
  type PaginationOptions,
  type PendingApproval,
  type PolicyRule,
  type PruneOptions,
  type PruneResult,
  type RoleDefinition,
  type RolePresence,
  type RoleWorkQueue,
  type RunnerControlState,
  type TaskRecord,
  type TaskStatus,
  type WakeEvent,
} from "./types.js";

export type BrokerEventType =
  | "message_created"
  | "message_status_changed"
  | "task_created"
  | "task_status_changed"
  | "approval_created"
  | "approval_resolved"
  | "policy_saved"
  | "policy_toggled"
  | "artifact_created"
  | "role_registered"
  | "history_pruned"
  | "outbox_enqueued"
  | "runner_control_changed";

export interface BrokerDomainEvent {
  type: BrokerEventType;
  data: unknown;
  timestamp: string;
}

const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  proposed: ["assigned", "cancelled"],
  assigned: ["in_progress", "cancelled"],
  in_progress: ["blocked", "awaiting_review", "failed", "cancelled"],
  blocked: ["in_progress", "failed", "cancelled"],
  awaiting_review: ["in_progress", "completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

export interface SendMessageInput {
  toRole: string;
  type: MessageType;
  payload: unknown;
  taskId?: string;
  references?: string[];
  riskTags?: string[];
  inReplyTo?: string;
  idempotencyKey?: string;
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  assignedTo?: string;
  idempotencyKey?: string;
}

export interface CreateArtifactInput {
  type: string;
  name: string;
  content?: string;
  contentUri?: string;
  visibleToRoles?: "all" | string[];
  relatedTaskId?: string;
  idempotencyKey?: string;
}

export const DEFAULT_MAX_PAYLOAD_SIZE_BYTES = 1 * 1024 * 1024; // 1 MB
export const DEFAULT_MAX_ARTIFACT_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

export interface BrokerOptions {
  now?: () => Date;
  id?: (prefix: string) => string;
  limits?: BrokerLimits;
}

export class AgentCorpBroker extends EventEmitter {
  readonly config: OrgConfig;
  readonly database: AgentCorpDatabase;
  readonly maxPayloadSizeBytes: number;
  readonly maxArtifactSizeBytes: number;
  private readonly roles: Map<string, RoleDefinition>;
  private readonly now: () => Date;
  private readonly id: (prefix: string) => string;

  constructor(config: OrgConfig, database: AgentCorpDatabase, options: BrokerOptions = {}) {
    super();
    this.config = config;
    this.database = database;
    this.maxPayloadSizeBytes = options.limits?.maxPayloadSizeBytes ?? config.limits?.max_message_payload_bytes ?? config.limits?.max_payload_size_bytes ?? DEFAULT_MAX_PAYLOAD_SIZE_BYTES;
    this.maxArtifactSizeBytes = options.limits?.maxArtifactSizeBytes ?? config.limits?.max_artifact_bytes ?? config.limits?.max_artifact_size_bytes ?? DEFAULT_MAX_ARTIFACT_SIZE_BYTES;
    this.roles = new Map(config.roles.map((role) => [role.id, role]));
    this.now = options.now ?? (() => new Date());
    this.id = options.id ?? ((prefix) => `${prefix}_${randomUUID()}`);
    this.seedPolicies();
  }

  private emitDomainEvent(type: BrokerEventType, data: unknown): void {
    const event: BrokerDomainEvent = {
      type,
      data,
      timestamp: this.timestamp(),
    };
    this.emit("event", event);
    this.emit(type, event);
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private role(roleId: string): RoleDefinition {
    const role = this.roles.get(roleId);
    invariant(role, "UNKNOWN_ROLE", `Unknown role: ${roleId}`);
    return role;
  }

  touchPresence(callerRole: string): void {
    this.role(callerRole);
    try {
      this.database.touchRolePresence(callerRole, this.timestamp());
    } catch {
      // Non-critical if table or column not yet migrated
    }
  }

  private executeIdempotent<T>(
    callerRole: string,
    operation: string,
    idempotencyKey: string | undefined,
    requestPayload: unknown,
    fn: () => T,
  ): T {
    this.touchPresence(callerRole);
    if (!idempotencyKey) {
      return fn();
    }
    const currentHash = createHash("sha256")
      .update(JSON.stringify(requestPayload ?? null))
      .digest("hex");

    return this.database.transaction(() => {
      const existing = this.database.getIdempotency(idempotencyKey, callerRole);
      if (existing) {
        if (existing.operation !== operation) {
          throw new AgentCorpError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key '${idempotencyKey}' was already used for operation '${existing.operation}', cannot reuse for '${operation}'`,
          );
        }
        if (existing.requestHash && existing.requestHash !== currentHash) {
          throw new AgentCorpError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key '${idempotencyKey}' was already used with a different request payload`,
          );
        }
        return JSON.parse(existing.responseJson) as T;
      }

      const result = fn();
      this.database.saveIdempotency({
        key: idempotencyKey,
        roleId: callerRole,
        operation,
        requestHash: currentHash,
        responseJson: JSON.stringify(result),
        createdAt: this.timestamp(),
      });
      return result;
    });
  }

  getOperation(callerRole: string, key: string): IdempotencyRecord | undefined {
    this.touchPresence(callerRole);
    return this.database.getIdempotency(key, callerRole);
  }

  private seedPolicies(): void {
    const timestamp = this.timestamp();
    this.database.transaction(() => {
      for (const initial of this.config.policies) {
        const id = initial.id ?? this.id("pol");
        if (this.database.getPolicy(id)) continue;
        const rule = policyFromConfig(initial, id, timestamp);
        if (rule.action === "delegate_to_role") {
          throw new AgentCorpError(
            "UNSUPPORTED_POLICY",
            `Policy ${rule.id} uses delegate_to_role, which is reserved for a future release`,
          );
        }
        this.database.insertPolicy(rule);
      }
    });
  }

  getRole(roleId: string): RoleDefinition {
    return this.role(roleId);
  }

  registerRole(roleId: string, agentId: string, declaredCapabilities: string[]): RoleDefinition {
    this.touchPresence(roleId);
    const role = this.role(roleId);
    const undeclared = declaredCapabilities.filter((capability) => !role.capabilities.includes(capability));
    invariant(
      undeclared.length === 0,
      "CAPABILITY_ESCALATION",
      `Role ${roleId} cannot claim undeclared capabilities: ${undeclared.join(", ")}`,
    );
    this.database.bindRole(roleId, agentId, declaredCapabilities, this.timestamp());
    this.emitDomainEvent("role_registered", { roleId, agentId, capabilities: declaredCapabilities });
    return role;
  }

  createTask(
    callerRole: string,
    input: CreateTaskInput,
  ): TaskRecord {
    return this.executeIdempotent(callerRole, "createTask", input.idempotencyKey, input, () => {
      this.role(callerRole);
      if (input.assignedTo) {
        this.assertRoute(callerRole, input.assignedTo);
      }
      const timestamp = this.timestamp();
      const task: TaskRecord = {
        taskId: this.id("task"),
        title: input.title,
        description: input.description ?? null,
        createdBy: callerRole,
        assignedTo: input.assignedTo ?? null,
        // An intended assignee must not receive actionable work until a linked
        // proposal has passed policy/human approval.
        status: "proposed",
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      this.database.insertTask(task);
      this.emitDomainEvent("task_created", task);
      return task;
    });
  }

  listTasksPaginated(callerRole: string, options?: PaginationOptions): PaginatedResult<TaskRecord> {
    this.touchPresence(callerRole);
    return this.database.listTasksForRolePaginated(callerRole, options);
  }

  listTasks(callerRole: string, options?: PaginationOptions): TaskRecord[] {
    this.touchPresence(callerRole);
    return this.database.listTasksForRole(callerRole, options);
  }

  sendMessage(callerRole: string, input: SendMessageInput): MessageRecord {
    return this.executeIdempotent(callerRole, "sendMessage", input.idempotencyKey, input, () => {
      this.assertRoute(callerRole, input.toRole);
      MessageTypeSchema.parse(input.type);
      const serializedPayload = JSON.stringify(input.payload ?? null);
      const payloadBytes = Buffer.byteLength(serializedPayload, "utf8");
      invariant(
        payloadBytes <= this.maxPayloadSizeBytes,
        "PAYLOAD_TOO_LARGE",
        `Message payload size (${payloadBytes} bytes) exceeds maximum allowed size of ${this.maxPayloadSizeBytes} bytes`,
      );
      const references = input.references ?? [];
      const riskTags = [...new Set(input.riskTags ?? [])].sort();

      if (input.taskId) {
        const task = this.database.getTask(input.taskId);
        invariant(task, "TASK_NOT_FOUND", `Task not found: ${input.taskId}`);
        this.assertTaskParticipant(task, callerRole);
      }
      if (input.inReplyTo) {
        const parent = this.database.getMessage(input.inReplyTo);
        invariant(parent, "MESSAGE_NOT_FOUND", `Reply target not found: ${input.inReplyTo}`);
        invariant(
          parent.taskId === (input.taskId ?? null),
          "INVALID_REPLY",
          "Reply target must belong to the same task",
        );
      }
      for (const artifactId of references) {
        const artifact = this.database.getArtifact(artifactId, false);
        invariant(artifact, "ARTIFACT_NOT_FOUND", `Artifact not found: ${artifactId}`);
        this.assertArtifactVisible(artifact, callerRole);
        this.assertArtifactVisible(artifact, input.toRole);
      }

      const decision = evaluatePolicy(this.database.listPolicies(), {
        subject: "message",
        fromRole: callerRole,
        toRole: input.toRole,
        messageType: input.type,
        riskTags,
      });
      invariant(
        decision.action !== "delegate_to_role",
        "UNSUPPORTED_POLICY",
        "delegate_to_role policies are not implemented in v0",
      );

      const timestamp = this.timestamp();
      const status = decision.action === "auto_approve" ? "delivered" : "pending_approval";
      const message: MessageRecord = {
        messageId: this.id("msg"),
        taskId: input.taskId ?? null,
        fromRole: callerRole,
        toRole: input.toRole,
        type: input.type,
        payload: input.payload,
        references,
        inReplyTo: input.inReplyTo ?? null,
        status,
        riskTags,
        createdAt: timestamp,
        resolvedAt: status === "delivered" ? timestamp : null,
      };

      let approvalId: string | undefined;
      let assignedTask: TaskRecord | undefined;
      const outboxEnqueued: OutboxRecord[] = [];
      this.database.transaction(() => {
        this.database.insertMessage(message);
        this.database.insertMessageEvent({
          id: this.id("evt"),
          messageId: message.messageId,
          status,
          actor: decision.action === "auto_approve" ? "policy_engine" : callerRole,
          note: decision.matchedRuleId ? `Matched policy ${decision.matchedRuleId}` : "Default fail-closed policy",
          createdAt: timestamp,
        });
        if (status === "pending_approval") {
          approvalId = this.id("apr");
          this.database.insertApproval({
            approvalId,
            subject: "message",
            subjectId: message.messageId,
            requestedBy: callerRole,
            status: "pending",
            context: {
              fromRole: callerRole,
              toRole: input.toRole,
              type: input.type,
              payload: input.payload,
              taskId: input.taskId ?? null,
              references,
              riskTags,
              matchedRuleId: decision.matchedRuleId,
            },
            createdAt: timestamp,
            decidedAt: null,
            decisionNote: null,
          });
        } else {
          assignedTask = this.assignTaskForApprovedProposal(message, timestamp);
          const msgEvt: WakeEvent = message.type === "proposal" ? "proposal_approved" : "message_delivered";
          const enqMsg = this.maybeEnqueueWake(
            msgEvt,
            message.toRole,
            message.taskId,
            message.messageId,
            { fromRole: message.fromRole, messageType: message.type },
            `${msgEvt}:${message.messageId}`,
            timestamp,
          );
          if (enqMsg) outboxEnqueued.push(enqMsg);
          if (assignedTask && assignedTask.assignedTo) {
            const enqTask = this.maybeEnqueueWake(
              "task_assigned",
              assignedTask.assignedTo,
              assignedTask.taskId,
              message.messageId,
              { title: assignedTask.title, status: assignedTask.status },
              `task_assigned:${assignedTask.taskId}:${assignedTask.assignedTo}`,
              timestamp,
            );
            if (enqTask) outboxEnqueued.push(enqTask);
          }
        }
      });

      this.emitDomainEvent("message_created", message);
      if (assignedTask) {
        this.emitDomainEvent("task_status_changed", {
          taskId: assignedTask.taskId,
          status: "assigned",
          task: assignedTask,
        });
      }
      if (status === "pending_approval" && approvalId) {
        this.emitDomainEvent("approval_created", {
          approvalId,
          subject: "message",
          subjectId: message.messageId,
          requestedBy: callerRole,
        });
      }
      for (const item of outboxEnqueued) {
        this.emitDomainEvent("outbox_enqueued", item);
      }

      return message;
    });
  }

  getInboxPaginated(callerRole: string, options?: PaginationOptions): PaginatedResult<MessageRecord> {
    this.touchPresence(callerRole);
    return this.database.listInboxPaginated(callerRole, options);
  }

  getInbox(callerRole: string, options?: PaginationOptions): MessageRecord[] {
    this.touchPresence(callerRole);
    return this.database.listInbox(callerRole, options);
  }

  getWorkQueue(callerRole: string, options?: { touchPresence?: boolean }): RoleWorkQueue {
    const shouldTouch = options?.touchPresence !== false;
    if (shouldTouch) {
      this.touchPresence(callerRole);
    } else {
      this.role(callerRole);
    }
    const unreadMessages = shouldTouch
      ? this.getInbox(callerRole)
      : this.database.listInbox(callerRole);
    const activeTasks = (shouldTouch
      ? this.listTasks(callerRole)
      : this.database.listTasksForRole(callerRole)).filter((task) =>
      !["completed", "failed", "cancelled"].includes(task.status));
    const nextActions: RoleWorkQueue["nextActions"] = [];
    const handoffTaskIds = new Set<string>();

    for (const message of unreadMessages) {
      const task = message.taskId ? this.database.getTask(message.taskId) : undefined;
      if (
        message.type === "proposal" && task && task.assignedTo === callerRole &&
        task.status === "assigned"
      ) {
        handoffTaskIds.add(task.taskId);
        nextActions.push({
          kind: "accept_handoff",
          priority: 100,
          reason: `Approved proposal from ${message.fromRole} is ready to start`,
          messageId: message.messageId,
          taskId: task.taskId,
          suggestedTool: {
            name: "accept_handoff",
            arguments: { message_id: message.messageId },
          },
        });
      } else {
        nextActions.push({
          kind: "acknowledge_message",
          priority: 80,
          reason: `Unread ${message.type} from ${message.fromRole}`,
          messageId: message.messageId,
          ...(message.taskId ? { taskId: message.taskId } : {}),
          suggestedTool: {
            name: "acknowledge_message",
            arguments: { message_id: message.messageId },
          },
        });
      }
    }

    for (const task of activeTasks) {
      if (task.assignedTo === callerRole && task.status === "assigned" && !handoffTaskIds.has(task.taskId)) {
        nextActions.push({
          kind: "start_task",
          priority: 70,
          reason: "Assigned task is ready to start",
          taskId: task.taskId,
          suggestedTool: {
            name: "update_task_status",
            arguments: { task_id: task.taskId, new_status: "in_progress", risk_tags: [] },
          },
        });
      } else if (task.assignedTo === callerRole && task.status === "blocked") {
        nextActions.push({
          kind: "resolve_blocker",
          priority: 90,
          reason: "Task is blocked; report or resolve the blocker before resuming",
          taskId: task.taskId,
        });
      } else if (task.assignedTo === callerRole && task.status === "in_progress") {
        nextActions.push({
          kind: "continue_task",
          priority: 50,
          reason: "Continue implementation or submit the task for review",
          taskId: task.taskId,
        });
      } else if (task.createdBy === callerRole && task.status === "proposed" && task.assignedTo) {
        const hasOpenProposal = this.database.listThread(task.taskId, callerRole).some((message) =>
          message.type === "proposal" && message.toRole === task.assignedTo &&
          !["rejected"].includes(message.status));
        if (hasOpenProposal) continue;
        nextActions.push({
          kind: "send_proposal",
          priority: 60,
          reason: `Task is waiting for an approved proposal to ${task.assignedTo}`,
          taskId: task.taskId,
          suggestedTool: {
            name: "send_message",
            arguments: {
              to_role: task.assignedTo,
              type: "proposal",
              task_id: task.taskId,
              payload: { objective: task.description ?? task.title },
              references: [],
              risk_tags: [],
            },
          },
        });
      } else if (task.createdBy === callerRole && task.status === "awaiting_review") {
        nextActions.push({
          kind: "review_task",
          priority: 70,
          reason: "Implementation is awaiting your review",
          taskId: task.taskId,
        });
      }
    }

    nextActions.sort((a, b) => b.priority - a.priority);
    const presence = this.database.listRolePresence();
    return {
      roleId: callerRole,
      generatedAt: this.timestamp(),
      summary: {
        unreadMessages: unreadMessages.length,
        activeTasks: activeTasks.length,
        blockedTasks: activeTasks.filter((task) => task.status === "blocked").length,
      },
      unreadMessages,
      activeTasks,
      nextActions,
      presence,
    };
  }

  acknowledgeMessage(callerRole: string, messageId: string): MessageRecord {
    this.touchPresence(callerRole);
    const message = this.database.getMessage(messageId);
    invariant(message, "MESSAGE_NOT_FOUND", `Message not found: ${messageId}`);
    invariant(message.toRole === callerRole, "FORBIDDEN", "Only the recipient can acknowledge a message");
    if (message.status === "acknowledged") return message;
    invariant(
      message.status === "delivered" || message.status === "approved",
      "INVALID_MESSAGE_STATE",
      `Cannot acknowledge a message in ${message.status} state`,
    );
    const timestamp = this.timestamp();
    this.database.transaction(() => {
      this.database.updateMessage(messageId, "acknowledged", timestamp);
      this.database.insertMessageEvent({
        id: this.id("evt"), messageId, status: "acknowledged", actor: callerRole,
        note: null, createdAt: timestamp,
      });
    });
    this.emitDomainEvent("message_status_changed", { messageId, status: "acknowledged", role: callerRole });
    return this.database.getMessage(messageId)!;
  }

  acceptHandoff(
    callerRole: string,
    messageId: string,
    idempotencyKey?: string,
  ): { message: MessageRecord; task: TaskRecord; pendingApproval: boolean } {
    return this.executeIdempotent(callerRole, "acceptHandoff", idempotencyKey, { messageId }, () => {
      const message = this.database.getMessage(messageId);
      invariant(message, "MESSAGE_NOT_FOUND", `Message not found: ${messageId}`);
      invariant(message.toRole === callerRole, "FORBIDDEN", "Only the recipient can accept a handoff");
      invariant(message.type === "proposal", "INVALID_HANDOFF", "A handoff must be a proposal message");
      invariant(message.taskId, "INVALID_HANDOFF", "A handoff proposal must reference a task");
      invariant(
        ["approved", "delivered", "acknowledged"].includes(message.status),
        "INVALID_MESSAGE_STATE",
        "The proposal must be approved and delivered before it can be accepted",
      );

      const task = this.database.getTask(message.taskId);
      invariant(task, "TASK_NOT_FOUND", `Task not found: ${message.taskId}`);
      invariant(task.assignedTo === callerRole, "FORBIDDEN", "The task is assigned to another role");

      const acknowledged = this.acknowledgeMessage(callerRole, messageId);
      if (!["proposed", "assigned"].includes(task.status)) {
        return { message: acknowledged, task, pendingApproval: false };
      }
      invariant(task.status === "assigned", "INVALID_HANDOFF", `Cannot accept a task in ${task.status} state`);
      const started = this.updateTaskStatus(callerRole, task.taskId, "in_progress");
      return { message: acknowledged, task: started.task, pendingApproval: started.pendingApproval };
    });
  }

  getThreadPaginated(callerRole: string, taskId: string, options?: PaginationOptions): PaginatedResult<MessageRecord> {
    this.touchPresence(callerRole);
    const task = this.database.getTask(taskId);
    invariant(task, "TASK_NOT_FOUND", `Task not found: ${taskId}`);
    this.assertTaskParticipant(task, callerRole);
    return this.database.listThreadPaginated(taskId, callerRole, options);
  }

  getThread(callerRole: string, taskId: string, options?: PaginationOptions): MessageRecord[] {
    this.touchPresence(callerRole);
    const task = this.database.getTask(taskId);
    invariant(task, "TASK_NOT_FOUND", `Task not found: ${taskId}`);
    this.assertTaskParticipant(task, callerRole);
    return this.database.listThread(taskId, callerRole, options);
  }

  createArtifact(callerRole: string, input: CreateArtifactInput): ArtifactRecord {
    return this.executeIdempotent(callerRole, "createArtifact", input.idempotencyKey, input, () => {
      const role = this.role(callerRole);
      invariant(
        (input.content === undefined) !== (input.contentUri === undefined),
        "INVALID_ARTIFACT",
        "Provide exactly one of content or contentUri",
      );
      if (input.content !== undefined) {
        const contentBytes = Buffer.byteLength(input.content, "utf8");
        invariant(
          contentBytes <= this.maxArtifactSizeBytes,
          "ARTIFACT_TOO_LARGE",
          `Artifact content size (${contentBytes} bytes) exceeds maximum allowed size of ${this.maxArtifactSizeBytes} bytes`,
        );
      }
      if (input.relatedTaskId) {
        const task = this.database.getTask(input.relatedTaskId);
        invariant(task, "TASK_NOT_FOUND", `Task not found: ${input.relatedTaskId}`);
        this.assertTaskParticipant(task, callerRole);
      }

      const visibility = input.visibleToRoles ?? role.artifact_visibility;
      if (visibility !== "all") {
        for (const roleId of visibility) this.role(roleId);
        invariant(
          visibility.includes(callerRole),
          "INVALID_VISIBILITY",
          "The producing role must retain visibility to its artifact",
        );
      }
      const contentValue = input.content ?? input.contentUri!;
      const artifact: ArtifactRecord = {
        artifactId: this.id("art"),
        type: input.type,
        name: input.name,
        producedBy: callerRole,
        ...(input.content === undefined ? {} : { content: input.content }),
        ...(input.contentUri === undefined ? {} : { contentUri: input.contentUri }),
        contentHash: createHash("sha256").update(contentValue).digest("hex"),
        visibleToRoles: visibility,
        relatedTaskId: input.relatedTaskId ?? null,
        createdAt: this.timestamp(),
      };
      this.database.insertArtifact(artifact);
      this.emitDomainEvent("artifact_created", artifact);
      return artifact;
    });
  }

  private hasRemainingVisibleArtifact(
    callerRole: string,
    taskId: string | null,
    afterTime: string,
    afterId: string,
  ): boolean {
    let cursor: string | undefined = encodeCursor(afterTime, afterId);
    while (cursor) {
      const page = this.database.listArtifactsPaginated(taskId, {
        limit: 50,
        cursor,
      });
      for (const art of page.items) {
        if (this.canSeeArtifact(art, callerRole)) {
          return true;
        }
      }
      cursor = page.nextCursor ?? undefined;
    }
    return false;
  }

  listArtifactsPaginated(
    callerRole: string,
    taskIdOrOptions?: string | PaginationOptions,
    maybeOptions?: PaginationOptions,
  ): PaginatedResult<ArtifactRecord> {
    this.touchPresence(callerRole);
    let taskId: string | null = null;
    let options: PaginationOptions | undefined;
    if (typeof taskIdOrOptions === "string") {
      taskId = taskIdOrOptions;
      options = maybeOptions;
    } else if (taskIdOrOptions && typeof taskIdOrOptions === "object") {
      options = taskIdOrOptions;
    } else {
      options = maybeOptions;
    }

    if (taskId) {
      const task = this.database.getTask(taskId);
      invariant(task, "TASK_NOT_FOUND", `Task not found: ${taskId}`);
      this.assertTaskParticipant(task, callerRole);
    }
    const targetLimit = this.database.resolveLimit(options?.limit);
    const collected: ArtifactRecord[] = [];
    let currentCursor = options?.cursor;
    let nextCursor: string | null = null;

    // Scan and fill until targetLimit visible items are collected or no more rows exist in DB
    while (collected.length < targetLimit) {
      const pageResult = this.database.listArtifactsPaginated(taskId, {
        limit: Math.max(targetLimit, 20),
        cursor: currentCursor,
      });
      if (pageResult.items.length === 0) {
        nextCursor = null;
        break;
      }
      for (let i = 0; i < pageResult.items.length; i++) {
        const artifact = pageResult.items[i]!;
        if (this.canSeeArtifact(artifact, callerRole)) {
          collected.push(artifact);
          if (collected.length === targetLimit) {
            // Check if any visible artifact remains after this item
            const remainingInBatch = pageResult.items.slice(i + 1);
            const hasVisibleInBatch = remainingInBatch.some((a) => this.canSeeArtifact(a, callerRole));
            if (hasVisibleInBatch) {
              nextCursor = encodeCursor(artifact.createdAt, artifact.artifactId);
            } else if (pageResult.nextCursor) {
              const hasMoreVisible = this.hasRemainingVisibleArtifact(
                callerRole,
                taskId,
                artifact.createdAt,
                artifact.artifactId,
              );
              nextCursor = hasMoreVisible ? encodeCursor(artifact.createdAt, artifact.artifactId) : null;
            } else {
              nextCursor = null;
            }
            break;
          }
        }
      }
      if (collected.length === targetLimit) {
        break;
      }
      if (!pageResult.nextCursor) {
        nextCursor = null;
        break;
      }
      currentCursor = pageResult.nextCursor;
    }

    return {
      items: collected,
      nextCursor,
    };
  }

  listArtifacts(
    callerRole: string,
    taskIdOrOptions?: string | PaginationOptions,
    maybeOptions?: PaginationOptions,
  ): ArtifactRecord[] {
    return this.listArtifactsPaginated(callerRole, taskIdOrOptions, maybeOptions).items;
  }

  getArtifact(callerRole: string, artifactId: string): ArtifactRecord {
    this.touchPresence(callerRole);
    const artifact = this.database.getArtifact(artifactId, true);
    invariant(artifact, "ARTIFACT_NOT_FOUND", `Artifact not found: ${artifactId}`);
    this.assertArtifactVisible(artifact, callerRole);
    return artifact;
  }

  updateTaskStatus(
    callerRole: string,
    taskId: string,
    requestedStatus: TaskStatus,
    riskTags: string[] = [],
    idempotencyKey?: string,
  ): { task: TaskRecord; pendingApproval: boolean } {
    return this.executeIdempotent(callerRole, "updateTaskStatus", idempotencyKey, { taskId, requestedStatus, riskTags }, () => {
      this.role(callerRole);
      const task = this.database.getTask(taskId);
      invariant(task, "TASK_NOT_FOUND", `Task not found: ${taskId}`);
      this.assertTaskParticipant(task, callerRole);
      const toStatus = TaskStatusSchema.parse(requestedStatus);
      invariant(
        TASK_TRANSITIONS[task.status].includes(toStatus),
        "INVALID_TASK_TRANSITION",
        `Task cannot transition from ${task.status} to ${toStatus}`,
      );

      if (this.database.hasPendingTransition(taskId, toStatus, callerRole)) {
        return { task, pendingApproval: true };
      }

      const decision = evaluatePolicy(this.database.listPolicies(), {
        subject: "task",
        fromRole: callerRole,
        ...(task.assignedTo ? { toRole: task.assignedTo } : {}),
        fromStatus: task.status,
        toStatus,
        riskTags: [...new Set(riskTags)].sort(),
      });
      invariant(
        decision.action !== "delegate_to_role",
        "UNSUPPORTED_POLICY",
        "delegate_to_role policies are not implemented in v0",
      );

      const timestamp = this.timestamp();
      if (decision.action === "auto_approve") {
        this.database.updateTaskStatus(taskId, toStatus, timestamp);
        const updated = this.database.getTask(taskId)!;
        this.emitDomainEvent("task_status_changed", { taskId, status: toStatus, task: updated });
        return { task: updated, pendingApproval: false };
      }

      const transitionId = this.id("trn");
      const approvalId = this.id("apr");
      this.database.transaction(() => {
        this.database.insertTransition({
          id: transitionId,
          taskId,
          fromStatus: task.status,
          toStatus,
          requestedBy: callerRole,
          status: "pending",
          createdAt: timestamp,
        });
        this.database.insertApproval({
          approvalId,
          subject: "task",
          subjectId: transitionId,
          requestedBy: callerRole,
          status: "pending",
          context: { taskId, fromStatus: task.status, toStatus, matchedRuleId: decision.matchedRuleId },
          createdAt: timestamp,
          decidedAt: null,
          decisionNote: null,
        });
      });

      this.emitDomainEvent("approval_created", {
        approvalId,
        subject: "task",
        subjectId: transitionId,
        taskId,
        fromStatus: task.status,
        toStatus,
      });

      return { task, pendingApproval: true };
    });
  }

  listPendingApprovals(): PendingApproval[] {
    return this.database.listPendingApprovals();
  }

  approve(approvalId: string, note?: string, editedPayload?: unknown): PendingApproval {
    const approval = this.database.getApproval(approvalId);
    invariant(approval, "APPROVAL_NOT_FOUND", `Approval not found: ${approvalId}`);
    invariant(approval.status === "pending", "APPROVAL_RESOLVED", "Approval has already been resolved");
    const timestamp = this.timestamp();

    let assignedTask: TaskRecord | undefined;
    let transitionedTask: TaskRecord | undefined;
    const outboxEnqueued: OutboxRecord[] = [];
    this.database.transaction(() => {
      if (approval.subject === "message") {
        const message = this.database.getMessage(approval.subjectId);
        invariant(message, "MESSAGE_NOT_FOUND", `Message not found: ${approval.subjectId}`);
        invariant(message.status === "pending_approval", "INVALID_MESSAGE_STATE", "Message is not pending approval");
        if (editedPayload !== undefined) {
          this.database.updateMessage(message.messageId, "edited", null, editedPayload);
          this.database.insertMessageEvent({
            id: this.id("evt"), messageId: message.messageId, status: "edited", actor: "human",
            note: note ?? null, createdAt: timestamp,
          });
        }
        this.database.updateMessage(message.messageId, "delivered", timestamp, editedPayload);
        this.database.insertMessageEvent({
          id: this.id("evt"), messageId: message.messageId, status: "delivered", actor: "human",
          note: note ?? null, createdAt: timestamp,
        });
        assignedTask = this.assignTaskForApprovedProposal(message, timestamp);
        const msgEvt: WakeEvent = message.type === "proposal" ? "proposal_approved" : "message_delivered";
        const enqMsg = this.maybeEnqueueWake(
          msgEvt,
          message.toRole,
          message.taskId,
          message.messageId,
          { fromRole: message.fromRole, messageType: message.type, approvalId },
          `${msgEvt}:${message.messageId}`,
          timestamp,
        );
        if (enqMsg) outboxEnqueued.push(enqMsg);
        if (assignedTask && assignedTask.assignedTo) {
          const enqTask = this.maybeEnqueueWake(
            "task_assigned",
            assignedTask.assignedTo,
            assignedTask.taskId,
            message.messageId,
            { title: assignedTask.title, status: assignedTask.status, approvalId },
            `task_assigned:${assignedTask.taskId}:${assignedTask.assignedTo}`,
            timestamp,
          );
          if (enqTask) outboxEnqueued.push(enqTask);
        }
      } else {
        invariant(editedPayload === undefined, "INVALID_APPROVAL_EDIT", "Task transitions cannot edit message payloads");
        const transition = this.database.getTransition(approval.subjectId);
        invariant(transition, "TRANSITION_NOT_FOUND", `Transition not found: ${approval.subjectId}`);
        const task = this.database.getTask(String(transition.task_id));
        invariant(task, "TASK_NOT_FOUND", `Task not found: ${String(transition.task_id)}`);
        invariant(
          task.status === String(transition.from_status),
          "STALE_TRANSITION",
          `Task state changed from ${String(transition.from_status)} to ${task.status} while approval was pending`,
        );
        this.database.updateTaskStatus(task.taskId, String(transition.to_status), timestamp);
        this.database.resolveTransition(approval.subjectId, "approved", timestamp);
        transitionedTask = this.database.getTask(task.taskId);
        if (transitionedTask) {
          const notifyRole = transitionedTask.createdBy !== String(transition.requested_by)
            ? transitionedTask.createdBy
            : transitionedTask.assignedTo;
          if (notifyRole) {
            const enqTrans = this.maybeEnqueueWake(
              "task_status_changed",
              notifyRole,
              transitionedTask.taskId,
              null,
              { fromStatus: transition.from_status, toStatus: transitionedTask.status, approvalId },
              `task_status_changed:${approval.subjectId}`,
              timestamp,
            );
            if (enqTrans) outboxEnqueued.push(enqTrans);
          }
        }
      }
      this.database.resolveApproval(approvalId, "approved", timestamp, note ?? null, editedPayload);
    });

    this.emitDomainEvent("approval_resolved", { approvalId, status: "approved", subject: approval.subject });
    if (approval.subject === "message") {
      this.emitDomainEvent("message_status_changed", { messageId: approval.subjectId, status: "delivered" });
      if (assignedTask) {
        this.emitDomainEvent("task_status_changed", {
          taskId: assignedTask.taskId,
          status: "assigned",
          task: assignedTask,
        });
      }
    } else {
      this.emitDomainEvent("task_status_changed", {
        transitionId: approval.subjectId,
        taskId: transitionedTask?.taskId,
        status: transitionedTask?.status,
        task: transitionedTask,
      });
    }
    for (const item of outboxEnqueued) {
      this.emitDomainEvent("outbox_enqueued", item);
    }

    return this.database.getApproval(approvalId)!;
  }

  reject(approvalId: string, note?: string): PendingApproval {
    const approval = this.database.getApproval(approvalId);
    invariant(approval, "APPROVAL_NOT_FOUND", `Approval not found: ${approvalId}`);
    invariant(approval.status === "pending", "APPROVAL_RESOLVED", "Approval has already been resolved");
    const timestamp = this.timestamp();
    this.database.transaction(() => {
      if (approval.subject === "message") {
        const message = this.database.getMessage(approval.subjectId);
        invariant(message, "MESSAGE_NOT_FOUND", `Message not found: ${approval.subjectId}`);
        this.database.updateMessage(message.messageId, "rejected", timestamp);
        this.database.insertMessageEvent({
          id: this.id("evt"), messageId: message.messageId, status: "rejected", actor: "human",
          note: note ?? null, createdAt: timestamp,
        });
      } else {
        this.database.resolveTransition(approval.subjectId, "rejected", timestamp);
      }
      this.database.resolveApproval(approvalId, "rejected", timestamp, note ?? null);
    });

    this.emitDomainEvent("approval_resolved", { approvalId, status: "rejected", subject: approval.subject });
    if (approval.subject === "message") {
      this.emitDomainEvent("message_status_changed", { messageId: approval.subjectId, status: "rejected" });
    }

    return this.database.getApproval(approvalId)!;
  }

  listPolicies(): PolicyRule[] {
    return this.database.listPolicies();
  }

  savePolicy(input: InitialPolicy): PolicyRule {
    const parsed = InitialPolicySchema.parse(input);
    invariant(
      parsed.action !== "delegate_to_role",
      "UNSUPPORTED_POLICY",
      "delegate_to_role policies are not implemented in v0",
    );
    if (parsed.from_role) this.role(parsed.from_role);
    if (parsed.to_role) this.role(parsed.to_role);
    if (parsed.delegate_role) this.role(parsed.delegate_role);

    const timestamp = this.timestamp();
    const id = parsed.id ?? this.id("pol");
    const existing = this.database.getPolicy(id);
    const policy: PolicyRule = {
      ...parsed,
      id,
      enabled: existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.database.upsertPolicy(policy);
    this.emitDomainEvent("policy_saved", policy);
    return policy;
  }

  setPolicyEnabled(policyId: string, enabled: boolean): PolicyRule {
    const policy = this.database.getPolicy(policyId);
    invariant(policy, "POLICY_NOT_FOUND", `Policy not found: ${policyId}`);
    this.database.setPolicyEnabled(policyId, enabled, this.timestamp());
    const updated = this.database.getPolicy(policyId)!;
    this.emitDomainEvent("policy_toggled", { policyId, enabled, policy: updated });
    return updated;
  }

  private assertRoute(fromRole: string, toRole: string): void {
    const sender = this.role(fromRole);
    this.role(toRole);
    invariant(
      sender.allowed_peers.includes(toRole),
      "ROUTE_FORBIDDEN",
      `Role ${fromRole} is not allowed to send to ${toRole}`,
    );
  }

  private assertTaskParticipant(task: TaskRecord, roleId: string): void {
    const involved = task.createdBy === roleId ||
      (task.assignedTo === roleId && task.status !== "proposed") ||
      this.database.listThread(task.taskId, roleId).length > 0;
    invariant(involved, "FORBIDDEN", `Role ${roleId} is not a participant in task ${task.taskId}`);
  }

  private assignTaskForApprovedProposal(message: MessageRecord, timestamp: string): TaskRecord | undefined {
    if (message.type !== "proposal" || !message.taskId) return undefined;
    const task = this.database.getTask(message.taskId);
    if (!task || task.status !== "proposed" || task.assignedTo !== message.toRole) return undefined;
    const transitionId = this.id("trn");
    this.database.insertTransition({
      id: transitionId,
      taskId: task.taskId,
      fromStatus: "proposed",
      toStatus: "assigned",
      requestedBy: message.fromRole,
      status: "approved",
      createdAt: timestamp,
    });
    this.database.resolveTransition(transitionId, "approved", timestamp);
    this.database.updateTaskStatus(task.taskId, "assigned", timestamp);
    return this.database.getTask(task.taskId);
  }

  prune(options: PruneOptions): PruneResult {
    const result = this.database.pruneHistory(options);
    if (!result.dryRun) {
      this.emitDomainEvent("history_pruned", result);
    }
    return result;
  }

  checkpointAndCompact(): {
    checkpoint: string;
    busy: boolean;
    logPages: number;
    checkpointedPages: number;
    vacuumed: boolean;
  } {
    return this.database.checkpointAndCompact();
  }

  listOutbox(status?: OutboxStatus, limit = 100): OutboxRecord[] {
    return this.database.listOutboxItems(status, limit);
  }

  cancelOutboxItem(outboxId: string): OutboxRecord | undefined {
    return this.database.cancelOutboxItem(outboxId, this.timestamp());
  }

  getRunnerControl(): RunnerControlState {
    return this.database.getRunnerControl();
  }

  pauseRunner(reason = "Paused by human operator"): RunnerControlState {
    const state = this.database.setRunnerPaused(true, reason, this.timestamp());
    this.emitDomainEvent("runner_control_changed", state);
    return state;
  }

  resumeRunner(): RunnerControlState {
    const state = this.database.setRunnerPaused(false, null, this.timestamp());
    this.emitDomainEvent("runner_control_changed", state);
    return state;
  }

  private maybeEnqueueWake(
    eventType: WakeEvent,
    targetRole: string,
    taskId: string | null,
    messageId: string | null,
    payload: unknown,
    idempotencyKey: string,
    timestamp: string,
  ): OutboxRecord | undefined {
    const role = this.roles.get(targetRole);
    if (!role?.wake || role.wake.mode === "manual") return undefined;
    if (!role.wake.events.includes(eventType)) return undefined;
    const item: OutboxRecord = {
      outboxId: this.id("out"),
      eventType,
      targetRole,
      taskId,
      messageId,
      payload,
      status: "pending",
      attempts: 0,
      maxAttempts: 5,
      leaseOwner: null,
      leaseExpiresAt: null,
      idempotencyKey,
      lastError: null,
      nextAttemptAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const inserted = this.database.insertOutboxItem(item);
    return inserted ? item : undefined;
  }

  private canSeeArtifact(artifact: ArtifactRecord, roleId: string): boolean {
    return artifact.visibleToRoles === "all" || artifact.visibleToRoles.includes(roleId);
  }

  private assertArtifactVisible(artifact: ArtifactRecord, roleId: string): void {
    invariant(
      this.canSeeArtifact(artifact, roleId),
      "ARTIFACT_FORBIDDEN",
      `Role ${roleId} cannot access artifact ${artifact.artifactId}`,
    );
  }
}
