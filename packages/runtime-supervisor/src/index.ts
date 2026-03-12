import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { LocalDatabase } from "@copal/db";
import type {
  AttachmentMode,
  ApprovalRecord,
  ArtifactRecord,
  CreateProjectInput,
  CreateTaskInput,
  CreateWorkerInput,
  DiffOperation,
  DiffPreview,
  FileFingerprint,
  IngestionDocumentRecord,
  IngestionIndexStats,
  IngestionSearchResult,
  StagedAttachmentSnapshot,
  TaskMessageRecord,
  TaskRunManifest,
  TaskRunRecord,
  TaskSpec,
  TaskWorkerRecord,
  UpdateTaskInput,
  VmStatus
} from "@copal/shared";
import type { PreviewKind, WorkspaceEvent, WorkspaceFileRecord } from "@copal/shared";
import { CodexAppServerClient } from "./codex-app-server.js";
import {
  buildChunkIdentifiers,
  isIngestiblePath,
  parseDocumentForIngestion
} from "./ingestion.js";

const execFileAsync = promisify(execFile);

interface InventoryEntry extends FileFingerprint {
  absolutePath: string;
}

interface RuntimeOptions {
  dataDir: string;
  vmHelperBinaryPath?: string;
}

export interface DemoCleanupResult {
  removedTaskCount: number;
  removedProjectCount: number;
  dedupedProjectCount: number;
}

interface SendTaskMessageResult {
  preparedRun: TaskRunRecord | null;
  userMessage: TaskMessageRecord;
  startedTurn: boolean;
}

interface PermissionGap {
  title: string;
  detail: string;
}

interface TaskExecutionContext {
  cwd: string;
  taskRun: TaskRunRecord | null;
  preparedRun: TaskRunRecord | null;
}

interface ActiveTurnState {
  taskId: string;
  threadId: string;
  turnId: string;
  kind: "task" | "worker";
  workerId?: string;
  assistantItemId?: string;
  assistantText: string;
  thinkingLabel: string;
  startedEmitted: boolean;
}

interface ResolvedWorkspaceFile extends WorkspaceFileRecord {
  absolutePath: string;
  rootPath: string;
}

export class VmHelperClient {
  constructor(private readonly helperBinaryPath?: string) {}

  private async invoke(command: "status" | "start" | "stop"): Promise<VmStatus> {
    if (!this.helperBinaryPath || !existsSync(this.helperBinaryPath)) {
      return {
        state: "stopped",
        detail: "VM helper is not built yet. Build native/vm-helper to enable real VM status.",
        helperBinary: this.helperBinaryPath
      };
    }

    try {
      const { stdout } = await execFileAsync(this.helperBinaryPath, [command]);
      const parsed = JSON.parse(stdout.trim()) as VmStatus;
      return {
        ...parsed,
        helperBinary: this.helperBinaryPath
      };
    } catch (error) {
      return {
        state: "error",
        detail: `Failed to invoke VM helper: ${String(error)}`,
        helperBinary: this.helperBinaryPath
      };
    }
  }

  async status(): Promise<VmStatus> {
    return this.invoke("status");
  }

  async start(): Promise<VmStatus> {
    return this.invoke("start");
  }

  async ensureRunning(): Promise<VmStatus> {
    const status = await this.status();
    if (status.state === "running" || !this.helperBinaryPath || !existsSync(this.helperBinaryPath)) {
      return status;
    }

    return this.start();
  }
}

export class CoPalRuntime {
  readonly db: LocalDatabase;
  readonly vm: VmHelperClient;
  private readonly dataDir: string;
  private readonly stagingRoot: string;
  private readonly events = new EventEmitter();
  private readonly loadedThreadIds = new Set<string>();
  private readonly turns = new Map<string, ActiveTurnState>();
  private readonly codex: CodexAppServerClient;

  constructor(options: RuntimeOptions) {
    this.dataDir = resolve(options.dataDir);
    this.stagingRoot = join(this.dataDir, "staging");
    this.db = new LocalDatabase(join(this.dataDir, "copal.sqlite"));
    this.vm = new VmHelperClient(options.vmHelperBinaryPath);
    this.codex = new CodexAppServerClient({
      onNotification: (notification) => {
        void this.handleCodexNotification(notification);
      },
      onServerRequest: (request) => this.handleCodexServerRequest(request),
      onStderr: (chunk) => {
        const filtered = filterCodexStderr(chunk);
        if (filtered) {
          process.stderr.write(filtered);
        }
      }
    });
  }

  async bootstrap(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    await mkdir(this.stagingRoot, { recursive: true });
    await this.vm.ensureRunning();
    const cleanup = this.db.cleanupHistoricalTaskMessages();
    if (cleanup.deletedCount > 0) {
      process.stdout.write(
        `[copal] cleaned ${cleanup.deletedCount} historical task message${cleanup.deletedCount === 1 ? "" : "s"}.\n`
      );
    }
    try {
      await this.codex.ensureReady();
    } catch (error) {
      process.stderr.write(
        `[copal] failed to warm codex app-server: ${String(error)}\n`
      );
    }
  }

  onEvent(listener: (event: WorkspaceEvent) => void): () => void {
    this.events.on("event", listener);
    return () => {
      this.events.off("event", listener);
    };
  }

  async getVmStatus(): Promise<VmStatus> {
    return this.vm.status();
  }

  listProjects() {
    return this.db.listProjects();
  }

  createProject(input: CreateProjectInput) {
    return this.db.createProject(input);
  }

  async deleteProject(projectId: string): Promise<boolean> {
    const tasks = this.db.listTasksByProject(projectId);
    for (const task of tasks) {
      await this.deleteTask(task.id);
    }
    return this.db.deleteProject(projectId);
  }

  listTasks() {
    return this.db.listTasks();
  }

  createTask(input: CreateTaskInput) {
    return this.db.createTask(input);
  }

  updateTask(taskId: string, input: UpdateTaskInput) {
    return this.db.updateTask(taskId, input);
  }

  listTaskWorkers(taskId: string) {
    return this.db.listTaskWorkers(taskId);
  }

  async createTaskWorker(taskId: string, input: CreateWorkerInput): Promise<TaskWorkerRecord> {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found.`);
    }

    const objective = input.objective.trim();
    if (!objective) {
      throw new Error("Worker objective is required.");
    }

    const context = await this.resolveTaskExecutionContext(task);
    const worker = this.db.createTaskWorker(taskId, {
      ...input,
      objective,
      attachmentIds:
        input.attachmentIds?.length ? input.attachmentIds : task.attachments.map((item) => item.id),
      taskRunId: input.taskRunId ?? context.taskRun?.id
    });

    this.recordRuntimeMessage(
      task.id,
      `Spawning a ${worker.role} worker to handle part of this task.\n\n${worker.objective}`
    );

    const threadId = await this.ensureWorkerThread(task, worker, context.cwd);
    const retrievedContext = await this.buildRetrievedContext(task, context.taskRun, worker.objective);
    const inputItems = [
      ...(retrievedContext
        ? [
            {
              type: "text" as const,
              text: retrievedContext,
              text_elements: []
            }
          ]
        : []),
      {
        type: "text" as const,
        text: buildWorkerPrompt(task, worker),
        text_elements: []
      }
    ];
    const turn = await this.codex.request<{ turn: { id: string } }>("turn/start", {
      threadId,
      cwd: context.cwd,
      approvalPolicy: "never",
      effort: "medium",
      input: inputItems
    });

    const runningWorker: TaskWorkerRecord = {
      ...worker,
      status: "running",
      threadId,
      taskRunId: context.taskRun?.id ?? worker.taskRunId,
      updatedAt: new Date().toISOString()
    };
    this.db.updateTaskWorker(runningWorker);
    this.turns.set(turn.turn.id, {
      taskId,
      threadId,
      turnId: turn.turn.id,
      kind: "worker",
      workerId: worker.id,
      assistantText: "",
      thinkingLabel: buildWorkerThinkingLabel(worker),
      startedEmitted: true
    });
    this.emitEvent({
      type: "task.worker",
      taskId,
      workerId: worker.id,
      status: "running",
      role: worker.role
    });
    return runningWorker;
  }

  async deleteTask(taskId: string): Promise<boolean> {
    const threadId = this.db.getTaskThreadId(taskId);
    if (threadId) {
      this.loadedThreadIds.delete(threadId);
    }
    for (const worker of this.db.listTaskWorkers(taskId)) {
      if (worker.threadId) {
        this.loadedThreadIds.delete(worker.threadId);
      }
    }

    for (const [turnId, state] of this.turns.entries()) {
      if (state.taskId === taskId) {
        this.turns.delete(turnId);
      }
    }

    const deletion = this.db.deleteTask(taskId);
    if (!deletion.deleted) {
      return false;
    }

    await Promise.all(
      deletion.stagingPaths.map((stagingPath) =>
        rm(stagingPath, { recursive: true, force: true }).catch(() => undefined)
      )
    );
    return true;
  }

  async cleanupDemoData(): Promise<DemoCleanupResult> {
    const smokePattern = /\bsmoke\b/i;
    let removedTaskCount = 0;
    let removedProjectCount = 0;
    let dedupedProjectCount = 0;

    const tasks = this.db.listTasks();
    for (const task of tasks) {
      if (smokePattern.test(task.title) || smokePattern.test(task.objective)) {
        if (await this.deleteTask(task.id)) {
          removedTaskCount += 1;
        }
      }
    }

    const projects = this.db.listProjects();
    const projectsBySignature = new Map<string, typeof projects>();
    for (const project of projects) {
      const key = `${project.name}::${project.rootPath}`;
      const existing = projectsBySignature.get(key);
      if (existing) {
        existing.push(project);
      } else {
        projectsBySignature.set(key, [project]);
      }
    }

    for (const groupedProjects of projectsBySignature.values()) {
      if (groupedProjects.length <= 1) {
        continue;
      }

      const sorted = [...groupedProjects].sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt)
      );
      for (const duplicate of sorted.slice(1)) {
        if (this.db.listTasksByProject(duplicate.id).length > 0) {
          continue;
        }
        if (this.db.deleteProject(duplicate.id)) {
          dedupedProjectCount += 1;
        }
      }
    }

    for (const project of this.db.listProjects()) {
      const isSmokeProject =
        smokePattern.test(project.name) || project.rootPath.includes("/.tmp/preview-smoke");
      if (!isSmokeProject) {
        continue;
      }
      if (await this.deleteProject(project.id)) {
        removedProjectCount += 1;
      }
    }

    return {
      removedTaskCount,
      removedProjectCount,
      dedupedProjectCount
    };
  }

  listTaskMessages(taskId: string) {
    return this.db.listTaskMessages(taskId);
  }

  async sendTaskMessage(taskId: string, content: string): Promise<SendTaskMessageResult> {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found.`);
    }

    const trimmed = content.trim();
    if (!trimmed) {
      throw new Error("Task message content is required.");
    }

    const userMessage = this.db.createTaskMessage({
      taskId,
      role: "user",
      content: trimmed
    });

    const permissionGap = assessPermissionGap(task, trimmed);
    if (permissionGap) {
      this.recordRuntimeMessage(
        task.id,
        `${permissionGap.title}\n\n${permissionGap.detail}`
      );
      return {
        preparedRun: null,
        userMessage,
        startedTurn: false
      };
    }

    const context = await this.resolveTaskExecutionContext(task);
    if (context.preparedRun) {
      this.recordRuntimeMessage(
        task.id,
        `Prepared a staged workspace for this task at \`${context.preparedRun.stagingPath}\`.`
      );
    }
    const threadId = await this.ensureTaskThread(task, context.cwd);
    const retrievedContext = await this.buildRetrievedContext(task, context.taskRun, trimmed);
    const input = [
      ...(retrievedContext
        ? [
            {
              type: "text" as const,
              text: retrievedContext,
              text_elements: []
            }
          ]
        : []),
      {
        type: "text" as const,
        text: trimmed,
        text_elements: []
      }
    ];
    const turn = await this.codex.request<{ turn: { id: string } }>("turn/start", {
      threadId,
      cwd: context.cwd,
      approvalPolicy: "never",
      effort: "medium",
      input
    });

    this.turns.set(turn.turn.id, {
      taskId,
      threadId,
      turnId: turn.turn.id,
      kind: "task",
      assistantText: "",
      thinkingLabel: inferThinkingLabel(task, trimmed),
      startedEmitted: true
    });

    this.emitEvent({
      type: "codex.turn.started",
      taskId,
      threadId,
      turnId: turn.turn.id,
      label: inferThinkingLabel(task, trimmed)
    });

    return {
      preparedRun: context.preparedRun,
      userMessage,
      startedTurn: true
    };
  }

  listTaskRuns(taskId: string) {
    return this.db.listTaskRuns(taskId);
  }

  listArtifacts(taskRunId: string) {
    return this.db.listArtifacts(taskRunId);
  }

  async listWorkspaceFiles(
    taskId: string,
    taskRunId?: string
  ): Promise<WorkspaceFileRecord[]> {
    return (await this.collectWorkspaceFiles(taskId, taskRunId)).map(
      ({ absolutePath: _absolutePath, rootPath: _rootPath, ...entry }) => entry
    );
  }

  async resolveWorkspaceFile(
    taskId: string,
    entryId: string,
    taskRunId?: string
  ): Promise<ResolvedWorkspaceFile> {
    const entries = await this.collectWorkspaceFiles(taskId, taskRunId);
    const entry = entries.find((candidate) => candidate.id === entryId);
    if (!entry) {
      throw new Error(`Workspace file ${entryId} not found for task ${taskId}.`);
    }
    return entry;
  }

  async resolveWorkspaceLink(
    taskId: string,
    reference: string,
    taskRunId?: string
  ): Promise<ResolvedWorkspaceFile | null> {
    const normalized = normalizeWorkspaceReference(reference);
    if (!normalized) {
      return null;
    }

    const entries = await this.collectWorkspaceFiles(taskId, taskRunId, 5000);
    const direct =
      entries.find((entry) => entry.absolutePath === normalized) ??
      entries.find((entry) => entry.relativePath === normalized) ??
      entries.find((entry) => stripRelativePrefix(entry.relativePath) === stripRelativePrefix(normalized));
    if (direct) {
      return direct;
    }

    const suffixMatch = entries.find((entry) =>
      entry.relativePath.endsWith(`/${stripRelativePrefix(normalized)}`)
    );
    if (suffixMatch) {
      return suffixMatch;
    }

    const basenameMatch = entries.filter((entry) => entry.name === basename(normalized));
    if (basenameMatch.length === 1) {
      return basenameMatch[0] ?? null;
    }

    return basenameMatch.sort((left, right) => left.relativePath.length - right.relativePath.length)[0] ?? null;
  }

  listApprovals(taskRunId: string) {
    return this.db.listApprovals(taskRunId);
  }

  listIngestionDocuments(taskId: string, taskRunId?: string): IngestionDocumentRecord[] {
    return this.db.listIngestionDocuments(taskId, taskRunId);
  }

  getIngestionStats(taskId: string, taskRunId?: string): IngestionIndexStats {
    return this.db.getIngestionStats(taskId, taskRunId);
  }

  searchIngestionIndex(
    taskId: string,
    query: string,
    options?: { taskRunId?: string; limit?: number }
  ): IngestionSearchResult[] {
    return this.db.searchIngestionChunks(taskId, query, options);
  }

  async buildTaskIngestionIndex(
    taskId: string,
    options?: {
      taskRunId?: string;
      force?: boolean;
    }
  ): Promise<IngestionIndexStats> {
    const existing = this.db.getIngestionStats(taskId, options?.taskRunId);
    if (!options?.force && existing.documentsIndexed > 0) {
      return existing;
    }

    const files = (await this.collectWorkspaceFiles(taskId, options?.taskRunId, 5000)).filter(
      (entry) => isIngestiblePath(entry.absolutePath)
    );
    this.db.clearIngestionScope(taskId, options?.taskRunId);

    for (const file of files) {
      const documentId = createHash("sha1")
        .update(`${taskId}:${options?.taskRunId ?? "global"}:${file.absolutePath}`)
        .digest("hex");
      const parsed = await parseDocumentForIngestion(file.absolutePath);
      const documentRecord: IngestionDocumentRecord = {
        id: documentId,
        taskId,
        taskRunId: options?.taskRunId,
        sourcePath: file.absolutePath,
        relativePath: file.relativePath,
        fileType: parsed.fileType,
        parser: parsed.parser,
        chunkCount: parsed.chunks.length,
        size: file.size,
        status: parsed.status,
        error: parsed.status === "failed" ? parsed.error : undefined,
        indexedAt: new Date().toISOString()
      };
      this.db.upsertIngestionDocument(documentRecord);

      if (parsed.status !== "indexed" || parsed.chunks.length === 0) {
        continue;
      }

      for (const chunk of buildChunkIdentifiers(documentId, parsed.chunks)) {
        this.db.insertIngestionChunk({
          chunkId: chunk.chunkId,
          documentId,
          taskId,
          taskRunId: options?.taskRunId,
          sourcePath: file.absolutePath,
          relativePath: file.relativePath,
          fileType: parsed.fileType,
          heading: chunk.heading,
          locator: chunk.locator,
          text: chunk.text
        });
      }
    }

    const stats = this.db.getIngestionStats(taskId, options?.taskRunId);
    if (options?.taskRunId) {
      const task = this.db.getTask(taskId);
      const run = this.db.getTaskRun(options.taskRunId);
      if (task && run) {
        try {
          const manifest = await this.readManifest(run.stagingPath);
          await this.updateWorkspaceScaffold(task, options.taskRunId, manifest);
        } catch {
          // Ignore metadata sync errors so indexing remains usable.
        }
      }
    }

    return stats;
  }

  async prepareTaskRun(taskId: string): Promise<TaskRunRecord> {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found.`);
    }

    const previousRun = this.db
      .listTaskRuns(taskId)
      .find((candidate) => candidate.status !== "failed");
    const runDir = join(this.stagingRoot, randomUUID());
    await mkdir(runDir, { recursive: true });
    const run = this.db.createTaskRun(taskId, runDir);

    try {
      const manifest = await this.stageTask(task, run.id, runDir);
      await this.writeWorkspaceScaffold(task, run, manifest, previousRun ?? null);
      await writeFile(
        join(runDir, "manifest.json"),
        JSON.stringify(manifest, null, 2),
        "utf8"
      );
      await this.seedRunMetadata(task, run.id, manifest);
      this.db.updateTaskRun({
        ...run,
        status: "ready",
        updatedAt: new Date().toISOString()
      });
      try {
        const stats = await this.buildTaskIngestionIndex(task.id, {
          taskRunId: run.id,
          force: true
        });
        if (stats.documentsIndexed > 0) {
          this.recordRuntimeMessage(
            task.id,
            `Prepared the Codex context index with ${stats.documentsIndexed} document${stats.documentsIndexed === 1 ? "" : "s"} and ${stats.chunksIndexed} chunks.`
          );
          await this.updateWorkspaceScaffold(task, run.id, manifest);
        }
      } catch (error) {
        this.recordRuntimeMessage(
          task.id,
          `The local context index could not be prebuilt for this run.\n\n${error instanceof Error ? error.message : String(error)}`
        );
      }
      return this.db.getTaskRun(run.id)!;
    } catch (error) {
      this.db.updateTaskRun({
        ...run,
        status: "failed",
        updatedAt: new Date().toISOString()
      });
      await rm(runDir, { recursive: true, force: true });
      throw error;
    }
  }

  resolveApproval(
    taskRunId: string,
    approvalId: string,
    status: ApprovalRecord["status"]
  ): ApprovalRecord {
    const approval = this.db
      .listApprovals(taskRunId)
      .find((candidate) => candidate.id === approvalId);
    if (!approval) {
      throw new Error(`Approval ${approvalId} not found for run ${taskRunId}.`);
    }

    const updated: ApprovalRecord = {
      ...approval,
      status,
      resolvedAt: status === "pending" ? undefined : new Date().toISOString()
    };
    this.db.upsertApproval(updated);
    return updated;
  }

  async previewTaskDiff(taskRunId: string): Promise<DiffPreview> {
    const run = this.db.getTaskRun(taskRunId);
    if (!run) {
      throw new Error(`Task run ${taskRunId} not found.`);
    }

    const manifest = await this.readManifest(run.stagingPath);
    const operations: DiffOperation[] = [];

    for (const attachment of manifest.attachments) {
      if (attachment.mode === "reference") {
        continue;
      }

      const hostInventory = await inventoryPath(attachment.hostPath);
      const stageInventory = await inventoryPath(attachment.stagingPath);
      const snapshotInventory = attachment.files;
      operations.push(
        ...buildDiffOperations(
          attachment.attachmentId,
          hostInventory,
          stageInventory,
          snapshotInventory
        )
      );
    }

    return {
      taskRunId,
      generatedAt: new Date().toISOString(),
      operations: operations.sort((left, right) => {
        const leftPath = left.targetPath ?? left.sourcePath ?? left.relativePath ?? "";
        const rightPath =
          right.targetPath ?? right.sourcePath ?? right.relativePath ?? "";
        return leftPath.localeCompare(rightPath);
      })
    };
  }

  private async stageTask(
    task: TaskSpec,
    taskRunId: string,
    runDir: string
  ): Promise<TaskRunManifest> {
    const attachmentsDir = join(runDir, "attachments");
    await mkdir(attachmentsDir, { recursive: true });

    const snapshots: StagedAttachmentSnapshot[] = [];

    for (const attachment of task.attachments) {
      const stagingPath = join(attachmentsDir, `${attachment.id}-${basename(attachment.hostPath)}`);
      await mkdir(stagingPath, { recursive: true });

      if (existsSync(attachment.hostPath)) {
        await cp(attachment.hostPath, stagingPath, { recursive: true });
      }

      snapshots.push({
        attachmentId: attachment.id,
        mode: attachment.mode,
        hostPath: attachment.hostPath,
        stagingPath,
        files: await inventoryPath(attachment.hostPath)
      });
    }

    return {
      taskRunId,
      taskId: task.id,
      createdAt: new Date().toISOString(),
      attachments: snapshots
    };
  }

  private async readManifest(runDir: string): Promise<TaskRunManifest> {
    const raw = await readFile(join(runDir, "manifest.json"), "utf8");
    return JSON.parse(raw) as TaskRunManifest;
  }

  private async seedRunMetadata(
    task: TaskSpec,
    taskRunId: string,
    manifest: TaskRunManifest
  ): Promise<void> {
    const editableCount = manifest.attachments.filter(
      (attachment) => attachment.mode === "editable"
    ).length;
    const outputAttachments = manifest.attachments.filter(
      (attachment) => attachment.mode === "output"
    );

    const approvals: ApprovalRecord[] = [
      {
        id: randomUUID(),
        taskRunId,
        kind: "command",
        status: "pending",
        title: "Allow Codex to use task-local tools inside the guest runtime",
        detail:
          "Shell commands stay inside the staged workspace and cannot write directly back to host folders.",
        createdAt: new Date().toISOString()
      },
      {
        id: randomUUID(),
        taskRunId,
        kind: "file",
        status: "pending",
        title: "Review staged filesystem changes before apply-back",
        detail:
          editableCount > 0
            ? `This run includes ${editableCount} editable root${editableCount === 1 ? "" : "s"} that will be compared before any host apply step.`
            : "No editable roots are attached yet. Add one if the task needs to rewrite files.",
        createdAt: new Date().toISOString()
      }
    ];

    if (task.browserEnabled) {
      approvals.push({
        id: randomUUID(),
        taskRunId,
        kind: "network",
        status: "pending",
        title: "Allow browser and network automation inside the VM",
        detail:
          "Browser sessions run inside the guest environment and downloads stay in staged output folders until reviewed.",
        createdAt: new Date().toISOString()
      });
    }

    if (outputAttachments.length > 0) {
      approvals.push({
        id: randomUUID(),
        taskRunId,
        kind: "artifact",
        status: "pending",
        title: "Approve generated deliverables before exporting to host folders",
        detail:
          "Artifacts stay inside guest staging until you explicitly apply them back to an output root.",
        createdAt: new Date().toISOString()
      });
    }

    for (const approval of approvals) {
      this.db.upsertApproval(approval);
    }

    for (const attachment of outputAttachments) {
      this.db.upsertArtifact({
        id: randomUUID(),
        taskRunId,
        guestPath: attachment.stagingPath,
        proposedHostPath: attachment.hostPath,
        type: "folder",
        status: "draft",
        createdAt: new Date().toISOString()
      });
    }
  }

  private emitEvent(event: WorkspaceEvent): void {
    this.events.emit("event", event);
  }

  private resolveThreadOwner(
    threadId: string
  ): { taskId: string; worker?: TaskWorkerRecord } | null {
    const taskId = this.db.getTaskIdByThreadId(threadId);
    if (taskId) {
      return { taskId };
    }

    const workerId = this.db.getTaskWorkerIdByThreadId(threadId);
    if (!workerId) {
      return null;
    }

    const worker = this.db.getTaskWorker(workerId);
    if (!worker) {
      return null;
    }

    return {
      taskId: worker.parentTaskId,
      worker
    };
  }

  private emitWorkerEvent(worker: TaskWorkerRecord): void {
    this.emitEvent({
      type: "task.worker",
      taskId: worker.parentTaskId,
      workerId: worker.id,
      status: worker.status,
      role: worker.role,
      summary: worker.summary
    });
  }

  private async resolveTaskExecutionContext(task: TaskSpec): Promise<TaskExecutionContext> {
    const latestRun = this.db
      .listTaskRuns(task.id)
      .find((candidate) => candidate.status !== "failed");
    if (latestRun && (await this.runMatchesTaskScope(task, latestRun))) {
      return {
        cwd: latestRun.stagingPath,
        taskRun: latestRun,
        preparedRun: null
      };
    }

    const preparedRun = await this.prepareTaskRun(task.id);
    return {
      cwd: preparedRun.stagingPath,
      taskRun: preparedRun,
      preparedRun
    };
  }

  private async runMatchesTaskScope(task: TaskSpec, run: TaskRunRecord): Promise<boolean> {
    try {
      const manifest = await this.readManifest(run.stagingPath);
      if (manifest.attachments.length !== task.attachments.length) {
        return false;
      }

      const currentScope = task.attachments
        .map((attachment) => `${attachment.id}:${attachment.mode}:${attachment.hostPath}`)
        .sort();
      const runScope = manifest.attachments
        .map((attachment) => `${attachment.attachmentId}:${attachment.mode}:${attachment.hostPath}`)
        .sort();

      return currentScope.every((entry, index) => entry === runScope[index]);
    } catch {
      return false;
    }
  }

  private async ensureTaskThread(task: TaskSpec, cwd: string): Promise<string> {
    const persistedThreadId = this.db.getTaskThreadId(task.id);
    if (persistedThreadId) {
      if (!this.loadedThreadIds.has(persistedThreadId)) {
        try {
          await this.codex.request("thread/resume", {
            threadId: persistedThreadId,
            cwd,
            approvalPolicy: "never",
            sandbox: "workspace-write",
            personality: "pragmatic",
            developerInstructions: buildDeveloperInstructions(task),
            persistExtendedHistory: true
          });
        } catch {
          this.loadedThreadIds.delete(persistedThreadId);
          return this.startTaskThread(task, cwd);
        }
        this.loadedThreadIds.add(persistedThreadId);
        this.recordRuntimeMessage(task.id, "Resumed the existing CoPal thread.");
      }
      return persistedThreadId;
    }

    return this.startTaskThread(task, cwd);
  }

  private async startTaskThread(task: TaskSpec, cwd: string): Promise<string> {
    const started = await this.codex.request<{
      thread: { id: string };
    }>("thread/start", {
      cwd,
      approvalPolicy: "never",
      sandbox: "workspace-write",
      personality: "pragmatic",
      developerInstructions: buildDeveloperInstructions(task),
      serviceName: "CoPal",
      persistExtendedHistory: true
    });
    this.db.setTaskThreadId(task.id, started.thread.id);
    this.loadedThreadIds.add(started.thread.id);
    this.recordRuntimeMessage(task.id, "Started a new CoPal thread for this task.");
    return started.thread.id;
  }

  private async ensureWorkerThread(
    task: TaskSpec,
    worker: TaskWorkerRecord,
    cwd: string
  ): Promise<string> {
    if (worker.threadId) {
      if (!this.loadedThreadIds.has(worker.threadId)) {
        try {
          await this.codex.request("thread/resume", {
            threadId: worker.threadId,
            cwd,
            approvalPolicy: "never",
            sandbox: "workspace-write",
            personality: "pragmatic",
            developerInstructions: buildWorkerDeveloperInstructions(task, worker),
            persistExtendedHistory: true
          });
        } catch {
          this.loadedThreadIds.delete(worker.threadId);
          return this.startWorkerThread(task, worker, cwd);
        }
        this.loadedThreadIds.add(worker.threadId);
      }
      return worker.threadId;
    }

    return this.startWorkerThread(task, worker, cwd);
  }

  private async startWorkerThread(
    task: TaskSpec,
    worker: TaskWorkerRecord,
    cwd: string
  ): Promise<string> {
    const started = await this.codex.request<{
      thread: { id: string };
    }>("thread/start", {
      cwd,
      approvalPolicy: "never",
      sandbox: "workspace-write",
      personality: "pragmatic",
      developerInstructions: buildWorkerDeveloperInstructions(task, worker),
      serviceName: `CoPal Worker:${worker.role}`,
      persistExtendedHistory: true
    });
    this.db.setTaskWorkerThreadId(worker.id, started.thread.id);
    this.loadedThreadIds.add(started.thread.id);
    return started.thread.id;
  }

  private async handleCodexNotification(notification: {
    method: string;
    params?: unknown;
  }): Promise<void> {
    switch (notification.method) {
      case "turn/started": {
        const params = notification.params as {
          threadId: string;
          turn: { id: string };
        };
        const owner = this.resolveThreadOwner(params.threadId);
        if (!owner) {
          return;
        }

        const state = this.turns.get(params.turn.id);
        if (!state) {
          this.turns.set(params.turn.id, {
            taskId: owner.taskId,
            threadId: params.threadId,
            turnId: params.turn.id,
            kind: owner.worker ? "worker" : "task",
            workerId: owner.worker?.id,
            assistantText: "",
            thinkingLabel: owner.worker
              ? buildWorkerThinkingLabel(owner.worker)
              : "Thinking through the request",
            startedEmitted: true
          });
          if (owner.worker) {
            this.emitWorkerEvent({
              ...owner.worker,
              status: "running",
              updatedAt: new Date().toISOString()
            });
          } else {
            this.emitEvent({
              type: "codex.turn.started",
              taskId: owner.taskId,
              threadId: params.threadId,
              turnId: params.turn.id,
              label: "Thinking through the request"
            });
          }
          return;
        }

        if (!state.startedEmitted && state.kind === "task") {
          state.startedEmitted = true;
          this.emitEvent({
            type: "codex.turn.started",
            taskId: state.taskId,
            threadId: state.threadId,
            turnId: state.turnId,
            label: state.thinkingLabel
          });
        }
        return;
      }

      case "item/reasoning/summaryTextDelta": {
        const params = notification.params as {
          threadId: string;
          turnId: string;
          delta: string;
        };
        const state = this.turns.get(params.turnId);
        if (!state || !params.delta.trim()) {
          return;
        }

        state.thinkingLabel = summarizeThinkingDelta(
          `${state.thinkingLabel} ${params.delta}`.trim()
        );
        if (state.kind === "worker") {
          return;
        }
        this.emitEvent({
          type: "codex.thinking",
          taskId: state.taskId,
          threadId: state.threadId,
          turnId: state.turnId,
          label: state.thinkingLabel
        });
        return;
      }

      case "item/agentMessage/delta": {
        const params = notification.params as {
          threadId: string;
          turnId: string;
          itemId: string;
          delta: string;
        };
        const state = this.turns.get(params.turnId);
        if (!state) {
          return;
        }

        state.assistantItemId = params.itemId;
        state.assistantText += params.delta;
        return;
      }

      case "item/started": {
        const params = notification.params as {
          threadId: string;
          turnId: string;
          item: Record<string, unknown> & {
            id: string;
            type: string;
          };
        };
        const state = this.turns.get(params.turnId);
        const owner = state
          ? {
              taskId: state.taskId,
              worker: state.workerId ? this.db.getTaskWorker(state.workerId) : undefined
            }
          : this.resolveThreadOwner(params.threadId);
        if (!owner) {
          return;
        }

        const detail = describeRuntimeItem(params.item, "started");
        const agentEvent = buildCodexAgentEvent(params.item, "started");
        if (agentEvent) {
          this.emitEvent({
            type: "task.agent",
            taskId: owner.taskId,
            agentId: agentEvent.agentId,
            status: agentEvent.status,
            label: agentEvent.label,
            detail: agentEvent.detail
          });
        }
        if (!detail) {
          return;
        }

        this.recordRuntimeMessage(owner.taskId, detail, `runtime:item:${params.item.id}:started`);
        return;
      }

      case "item/completed": {
        const params = notification.params as {
          threadId: string;
          turnId: string;
          item: Record<string, unknown> & {
            type: string;
            id: string;
            text?: string;
            phase?: "commentary" | "final_answer" | null;
          };
        };
        const state = this.turns.get(params.turnId);
        if (
          params.item.type === "agentMessage" &&
          params.item.phase === "commentary" &&
          typeof params.item.text === "string"
        ) {
          if (state) {
            state.thinkingLabel = summarizeThinkingDelta(params.item.text);
            if (state.kind === "task") {
              this.emitEvent({
                type: "codex.thinking",
                taskId: state.taskId,
                threadId: state.threadId,
                turnId: state.turnId,
                label: state.thinkingLabel
              });
            }
          }
          return;
        }

        const owner =
          state
            ? {
                taskId: state.taskId,
                worker: state.workerId ? this.db.getTaskWorker(state.workerId) : undefined
              }
            : this.resolveThreadOwner(params.threadId);
        if (!owner) {
          return;
        }

        if (params.item.type !== "agentMessage" || typeof params.item.text !== "string") {
          const agentEvent = buildCodexAgentEvent(params.item, "completed");
          if (agentEvent) {
            this.emitEvent({
              type: "task.agent",
              taskId: owner.taskId,
              agentId: agentEvent.agentId,
              status: agentEvent.status,
              label: agentEvent.label,
              detail: agentEvent.detail
            });
          }
          const detail = describeRuntimeItem(params.item, "completed");
          if (detail) {
            this.recordRuntimeMessage(
              owner.taskId,
              detail,
              `runtime:item:${params.item.id}:completed`
            );
          }
          return;
        }

        if (state?.kind === "worker" && state.workerId) {
          state.assistantText = params.item.text;
          return;
        }

        const message = this.db.upsertTaskMessage({
          id: params.item.id,
          taskId: owner.taskId,
          role: "assistant",
          content: params.item.text
        });
        this.emitEvent({
          type: "codex.message.completed",
          taskId: owner.taskId,
          threadId: params.threadId,
          turnId: params.turnId,
          message
        });
        return;
      }

      case "turn/completed": {
        const params = notification.params as {
          threadId: string;
          turn: {
            id: string;
            status: string;
            error?: { message?: string } | null;
          };
        };
        const state =
          this.turns.get(params.turn.id) ??
          (() => {
            const owner = this.resolveThreadOwner(params.threadId);
            return owner
              ? {
                  taskId: owner.taskId,
                  threadId: params.threadId,
                  turnId: params.turn.id,
                  kind: owner.worker ? "worker" : "task",
                  workerId: owner.worker?.id,
                  assistantText: "",
                  thinkingLabel: "",
                  startedEmitted: true
                }
              : null;
          })();

        if (!state) {
          return;
        }

        if (state.kind === "worker" && state.workerId) {
          const worker = this.db.getTaskWorker(state.workerId);
          if (worker) {
            const completedWorker: TaskWorkerRecord = {
              ...worker,
              status: params.turn.status === "failed" ? "failed" : "completed",
              summary:
                params.turn.status === "failed"
                  ? params.turn.error?.message ?? "Worker failed."
                  : state.assistantText.trim() || worker.summary,
              threadId: state.threadId,
              updatedAt: new Date().toISOString(),
              completedAt: new Date().toISOString(),
              taskRunId: worker.taskRunId
            };
            this.db.updateTaskWorker(completedWorker);
            this.emitWorkerEvent(completedWorker);
            if (params.turn.status === "failed") {
              this.recordRuntimeMessage(
                state.taskId,
                `${formatWorkerLabel(worker.role)} worker could not finish.\n\n${completedWorker.summary ?? "Unknown failure."}`
              );
            } else {
              this.recordRuntimeMessage(
                state.taskId,
                `${formatWorkerLabel(worker.role)} worker finished.\n\n${truncateForLog(
                  completedWorker.summary ?? "Done.",
                  600
                )}`
              );
            }
          }
          this.turns.delete(params.turn.id);
          return;
        }

        if (params.turn.status === "failed") {
          const detail = params.turn.error?.message ?? "Codex could not finish this turn.";
          this.db.createTaskMessage({
            taskId: state.taskId,
            role: "system",
            content: `Codex could not finish this turn.\n\n${detail}`
          });
          this.emitEvent({
            type: "task.message",
            taskId: state.taskId
          });
          this.emitEvent({
            type: "codex.turn.completed",
            taskId: state.taskId,
            threadId: state.threadId,
            turnId: state.turnId,
            status: "failed",
            error: detail
          });
        } else {
          this.emitEvent({
            type: "codex.turn.completed",
            taskId: state.taskId,
            threadId: state.threadId,
            turnId: state.turnId,
            status: "completed"
          });
        }

        this.turns.delete(params.turn.id);
        return;
      }

      default:
        return;
    }
  }

  private handleCodexServerRequest(request: {
    method: string;
    params?: unknown;
  }): unknown {
    switch (request.method) {
      case "item/commandExecution/requestApproval": {
        const params = request.params as
          | {
              threadId?: string;
              command?: string;
              cmd?: string;
            }
          | undefined;
        const taskId =
          typeof params?.threadId === "string"
            ? this.resolveThreadOwner(params.threadId)?.taskId
            : undefined;
        if (taskId) {
          const command = readFirstString(params, ["command", "cmd"]);
          this.recordRuntimeMessage(
            taskId,
            command
              ? `Allowing command execution in the staged workspace: \`${truncateForLog(command, 120)}\``
              : "Allowing command execution in the staged workspace."
          );
        }
        return {
          decision: "accept"
        };
      }
      case "item/fileChange/requestApproval": {
        const params = request.params as { threadId?: string } | undefined;
        const taskId =
          typeof params?.threadId === "string"
            ? this.resolveThreadOwner(params.threadId)?.taskId
            : undefined;
        if (taskId) {
          this.recordRuntimeMessage(
            taskId,
            "Allowing staged file updates. Changes will remain in the workspace until reviewed."
          );
        }
        return {
          decision: "accept"
        };
      }
      case "item/tool/requestUserInput":
        return {
          answers: {}
        };
      case "mcpServer/elicitation/request":
        return {
          action: "decline"
        };
      case "item/tool/call":
        return {
          contentItems: [
            {
              type: "text",
              text: "Dynamic tool calls are not available in this local client yet."
            }
          ],
          success: false
        };
      default:
        return null;
    }
  }

  private async collectWorkspaceFiles(
    taskId: string,
    taskRunId?: string,
    limit = 250
  ): Promise<ResolvedWorkspaceFile[]> {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found.`);
    }

    const run =
      (taskRunId ? this.db.getTaskRun(taskRunId) : undefined) ??
      this.db.listTaskRuns(taskId)[0];
    const roots: Array<{
      rootPath: string;
      sourceLabel: string;
      sourceKind: "project" | "attachment" | "staging";
      attachmentMode?: AttachmentMode;
    }> = [];

    if (run) {
      roots.push({
        rootPath: run.stagingPath,
        sourceLabel: "Staged workspace",
        sourceKind: "staging"
      });
    } else if (task.attachments.length > 0) {
      for (const attachment of task.attachments) {
        roots.push({
          rootPath: attachment.hostPath,
          sourceLabel: `${attachment.mode} attachment`,
          sourceKind: "attachment",
          attachmentMode: attachment.mode
        });
      }
    } else {
      const project = this.db.getProject(task.projectId);
      if (project) {
        roots.push({
          rootPath: project.rootPath,
          sourceLabel: "Project root",
          sourceKind: "project"
        });
      }
    }

    const entries: ResolvedWorkspaceFile[] = [];
    for (const root of roots) {
      entries.push(
        ...(await collectWorkspaceFilesFromRoot(taskId, run?.id, root.rootPath, {
          sourceLabel: root.sourceLabel,
          sourceKind: root.sourceKind,
          attachmentMode: root.attachmentMode
        }))
      );
    }

    return entries
      .filter((entry) => !shouldHideWorkspacePath(entry.relativePath))
      .sort((left, right) => left.relativePath.localeCompare(right.relativePath))
      .slice(0, limit);
  }

  private async buildRetrievedContext(
    task: TaskSpec,
    taskRun: TaskRunRecord | null,
    message: string
  ): Promise<string | null> {
    if (!taskRun || !shouldUseLocalRetrieval(task, message)) {
      return null;
    }

    const statsBefore = this.db.getIngestionStats(task.id, taskRun.id);
    const stats =
      statsBefore.documentsIndexed > 0
        ? statsBefore
        : await this.buildTaskIngestionIndex(task.id, { taskRunId: taskRun.id, force: true });

    if (statsBefore.documentsIndexed === 0 && stats.documentsIndexed > 0) {
      this.recordRuntimeMessage(
        task.id,
        `Indexed ${stats.documentsIndexed} local document${stats.documentsIndexed === 1 ? "" : "s"} into the context store (${stats.chunksIndexed} chunks).`
      );
    }

    const results = this.db.searchIngestionChunks(task.id, message, {
      taskRunId: taskRun.id,
      limit: 6
    });
    if (results.length === 0) {
      return null;
    }

    const uniqueDocs = new Set(results.map((result) => result.relativePath));
    this.recordRuntimeMessage(
      task.id,
      `Retrieved ${results.length} relevant context chunk${results.length === 1 ? "" : "s"} from ${uniqueDocs.size} local document${uniqueDocs.size === 1 ? "" : "s"}.`
    );

    return [
      "Local retrieved context from the staged workspace. Prefer these excerpts before broad exploration, and cite relative file paths when relying on them.",
      ...results.map((result, index) =>
        [
          `${index + 1}. ${result.relativePath}${result.heading ? ` — ${result.heading}` : ""}${result.locator ? ` (${result.locator})` : ""}`,
          result.snippet || result.text.slice(0, 600)
        ].join("\n")
      )
    ].join("\n\n");
  }

  private async writeWorkspaceScaffold(
    task: TaskSpec,
    run: TaskRunRecord,
    manifest: TaskRunManifest,
    previousRun: TaskRunRecord | null
  ): Promise<void> {
    const metaDir = join(run.stagingPath, ".copal");
    await mkdir(metaDir, { recursive: true });

    let previousMemory = "";
    if (previousRun) {
      for (const candidate of [".copal", ".codex-cowork", ".codex-copal"]) {
        try {
          previousMemory = await readFile(
            join(previousRun.stagingPath, candidate, "workspace-memory.md"),
            "utf8"
          );
          break;
        } catch {
          previousMemory = "";
        }
      }
    }

    const scopeLines = manifest.attachments.map((attachment) =>
      `- ${attachment.mode}: ${attachment.hostPath} -> ${relative(run.stagingPath, attachment.stagingPath)}`
    );

    const memorySections = [
      "# CoPal Workspace Memory",
      "",
      "This file lives inside the staged workspace so Codex can preserve durable task memory across turns and across restaged workspaces.",
      "",
      "## Task",
      `- Title: ${task.title}`,
      `- Objective: ${task.objective}`,
      `- Auth: ${task.authMode === "chatgpt" ? "ChatGPT sign-in" : "API key"}`,
      `- Browser: ${task.browserEnabled ? "enabled" : "disabled"}`,
      "",
      "## Scope",
      ...(scopeLines.length > 0 ? scopeLines : ["- No scoped folders attached yet."]),
      "",
      "## Working Notes",
      "- Add durable facts, evolving plans, and handoff notes here when the task spans multiple turns.",
      "- Keep this concise and update it when the plan or discovered facts change.",
      ""
    ];

    if (previousMemory.trim()) {
      memorySections.push(
        "## Previous Memory",
        "",
        previousMemory.trim().slice(0, 4000),
        ""
      );
    }

    await writeFile(join(metaDir, "workspace-memory.md"), memorySections.join("\n"), "utf8");
    await writeFile(
      join(metaDir, "workspace-map.json"),
      JSON.stringify(
        {
          taskId: task.id,
          taskTitle: task.title,
          taskObjective: task.objective,
          runId: run.id,
          stagingPath: run.stagingPath,
          attachments: manifest.attachments.map((attachment) => ({
            attachmentId: attachment.attachmentId,
            mode: attachment.mode,
            hostPath: attachment.hostPath,
            stagingPath: attachment.stagingPath
          }))
        },
        null,
        2
      ),
      "utf8"
    );
  }

  private async updateWorkspaceScaffold(
    task: TaskSpec,
    taskRunId: string,
    manifest: TaskRunManifest
  ): Promise<void> {
    const run = this.db.getTaskRun(taskRunId);
    if (!run) {
      return;
    }

    const stats = this.db.getIngestionStats(task.id, taskRunId);
    const metaDir = join(run.stagingPath, ".copal");
    await mkdir(metaDir, { recursive: true });
    await writeFile(
      join(metaDir, "context-index.json"),
      JSON.stringify(
        {
          taskId: task.id,
          taskRunId,
          generatedAt: new Date().toISOString(),
          stats,
          documents: this.db.listIngestionDocuments(task.id, taskRunId),
          attachments: manifest.attachments.map((attachment) => ({
            attachmentId: attachment.attachmentId,
            mode: attachment.mode,
            hostPath: attachment.hostPath,
            stagingPath: attachment.stagingPath
          }))
        },
        null,
        2
      ),
      "utf8"
    );
  }

  private recordRuntimeMessage(taskId: string, content: string, id?: string): void {
    const trimmed = content.trim();
    if (!trimmed) {
      return;
    }

    this.db.upsertTaskMessage({
      id,
      taskId,
      role: "system",
      content: trimmed
    });
    this.emitEvent({
      type: "task.message",
      taskId
    });
  }

  async close(): Promise<void> {
    await this.codex.close();
    this.db.close();
  }
}

export async function inventoryPath(rootPath: string): Promise<Record<string, FileFingerprint>> {
  if (!existsSync(rootPath)) {
    return {};
  }

  const entries = await walk(rootPath);
  return Object.fromEntries(
    entries.map((entry) => [
      entry.relativePath,
      {
        relativePath: entry.relativePath,
        size: entry.size,
        sha1: entry.sha1,
        mtimeMs: entry.mtimeMs
      }
    ])
  );
}

async function walk(rootPath: string): Promise<InventoryEntry[]> {
  const normalizedRoot = resolve(rootPath);
  const results: InventoryEntry[] = [];

  async function visit(directory: string): Promise<void> {
    const children = await readdir(directory, { withFileTypes: true });
    for (const child of children) {
      const absolutePath = join(directory, child.name);
      if (child.isDirectory()) {
        await visit(absolutePath);
        continue;
      }
      if (!child.isFile()) {
        continue;
      }

      const fileStat = await stat(absolutePath);
      const relativePath = relative(normalizedRoot, absolutePath);
      const content = await readFile(absolutePath);
      const sha1 = createHash("sha1").update(content).digest("hex");
      results.push({
        absolutePath,
        relativePath,
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        sha1
      });
    }
  }

  await visit(normalizedRoot);
  return results.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

function buildDiffOperations(
  attachmentId: string,
  hostInventory: Record<string, FileFingerprint>,
  stageInventory: Record<string, FileFingerprint>,
  snapshotInventory: Record<string, FileFingerprint>
): DiffOperation[] {
  const operations: DiffOperation[] = [];
  const createOps: DiffOperation[] = [];
  const deleteOps: DiffOperation[] = [];

  const hostPaths = new Set(Object.keys(hostInventory));
  const stagePaths = new Set(Object.keys(stageInventory));

  for (const relativePath of new Set([...hostPaths, ...stagePaths])) {
    const host = hostInventory[relativePath];
    const stage = stageInventory[relativePath];
    const snapshot = snapshotInventory[relativePath];

    if (host && stage) {
      if (host.sha1 !== stage.sha1) {
        operations.push({
          id: randomUUID(),
          attachmentId,
          kind: "modify",
          relativePath,
          sourcePath: relativePath,
          targetPath: relativePath,
          size: stage.size,
          sha1: stage.sha1,
          stale: Boolean(snapshot && snapshot.sha1 !== host.sha1),
          reason:
            snapshot && snapshot.sha1 !== host.sha1
              ? "Host file changed after staging started."
              : undefined
        });
      }
      continue;
    }

    if (!host && stage) {
      createOps.push({
        id: randomUUID(),
        attachmentId,
        kind: "create",
        relativePath,
        targetPath: relativePath,
        size: stage.size,
        sha1: stage.sha1,
        stale: Boolean(snapshot),
        reason: snapshot
          ? "Host path existed at staging time but is now missing or changed."
          : undefined
      });
      continue;
    }

    if (host && !stage) {
      deleteOps.push({
        id: randomUUID(),
        attachmentId,
        kind: "delete",
        relativePath,
        sourcePath: relativePath,
        size: host.size,
        sha1: host.sha1,
        stale: Boolean(snapshot && snapshot.sha1 !== host.sha1),
        reason:
          snapshot && snapshot.sha1 !== host.sha1
            ? "Host file changed after staging started."
            : undefined
      });
    }
  }

  const pairedDeletes = new Set<string>();
  const pairedCreates = new Set<string>();
  for (const createOp of createOps) {
    const match = deleteOps.find(
      (candidate) =>
        !pairedDeletes.has(candidate.id) &&
        candidate.sha1 === createOp.sha1 &&
        candidate.size === createOp.size
    );
    if (!match) {
      continue;
    }

    pairedDeletes.add(match.id);
    pairedCreates.add(createOp.id);
    operations.push({
      id: randomUUID(),
      attachmentId,
      kind: "move",
      sourcePath: match.sourcePath,
      targetPath: createOp.targetPath,
      size: createOp.size,
      sha1: createOp.sha1,
      stale: createOp.stale || match.stale,
      reason: createOp.reason ?? match.reason
    });
  }

  operations.push(
    ...createOps.filter((operation) => !pairedCreates.has(operation.id)),
    ...deleteOps.filter((operation) => !pairedDeletes.has(operation.id))
  );

  return operations;
}

export function summarizeDiff(preview: DiffPreview): Record<DiffOperation["kind"], number> {
  return preview.operations.reduce<Record<DiffOperation["kind"], number>>(
    (summary, operation) => {
      summary[operation.kind] += 1;
      return summary;
    },
    {
      create: 0,
      modify: 0,
      delete: 0,
      move: 0
    }
  );
}

export function createPlaceholderArtifact(taskRunId: string, guestPath: string): ArtifactRecord {
  return {
    id: randomUUID(),
    taskRunId,
    guestPath,
    type: "other",
    status: "draft",
    createdAt: new Date().toISOString()
  };
}

function buildDeveloperInstructions(task: TaskSpec): string {
  const scopeSummary =
    task.attachments.length === 0
      ? "No host folders are attached to this task yet. Work only inside the isolated scratch workspace until the user grants folder access."
      : `The task currently includes ${task.attachments.length} scoped folder attachment${task.attachments.length === 1 ? "" : "s"}, each staged under the local attachments directory. Reference folders are readable copies, while editable and output folders are writable staged copies.`;
  const browserSummary = task.browserEnabled
    ? "Browser automation is enabled for this task."
    : "Browser automation is disabled for this task.";

  return [
    "You are CoPal, a local task assistant built on Codex.",
    "Work from the approved local workspace, stay concise, and keep outputs directly useful.",
    "When local retrieved context is supplied, use it first and cite relative workspace paths in your answer when helpful.",
    "Use `.copal/workspace-map.json` to understand the staged workspace layout and attachment mapping before touching files.",
    "Use `.copal/workspace-memory.md` as the durable task memory file for important discovered facts, plans, and handoff notes when the task spans multiple turns.",
    "Read and write files only inside the staged workspace. Editable and output changes stay staged until the host apply step reviews them.",
    scopeSummary,
    browserSummary
  ].join(" ");
}

function buildWorkerDeveloperInstructions(task: TaskSpec, worker: TaskWorkerRecord): string {
  return [
    buildDeveloperInstructions(task),
    `You are the ${worker.role} worker for this task.`,
    "Focus only on the assigned subtask and return a concise completion summary when done.",
    "Prefer leaving concrete files or edits in the staged workspace over long narrative updates when the task calls for outputs.",
    "Do not re-plan the whole task. Execute the assigned slice, summarize the result, and stop."
  ].join(" ");
}

function buildWorkerPrompt(task: TaskSpec, worker: TaskWorkerRecord): string {
  return [
    `Parent task: ${task.title}`,
    `Parent objective: ${task.objective}`,
    `Worker role: ${worker.role}`,
    `Assigned subtask: ${worker.objective}`,
    "Use the current staged workspace and any supplied retrieved context.",
    "When you finish, provide a concise summary of what you found, changed, or created."
  ].join("\n\n");
}

function buildWorkerThinkingLabel(worker: TaskWorkerRecord): string {
  return `Working on the ${worker.role} subtask`;
}

function inferThinkingLabel(task: TaskSpec, message: string): string {
  if (/pdf|docx|report|memo|summary|study/i.test(message)) {
    return "Planning the deliverable";
  }
  if (/folder|file|scope|attach|editable|reference|output/i.test(message)) {
    return "Checking workspace scope";
  }
  if (task.browserEnabled && /browse|browser|website|search|chrome|page/i.test(message)) {
    return "Reviewing the task and browser context";
  }
  return "Thinking through the request";
}

function formatWorkerLabel(role: string): string {
  return role
    .split(/[-_]/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function assessPermissionGap(task: TaskSpec, message: string): PermissionGap | null {
  const scope = `${task.objective} ${message}`.toLowerCase();
  const hasReadAccess = task.attachments.length > 0;
  const hasEditableAccess = task.attachments.some((attachment) => attachment.mode === "editable");
  const hasOutputAccess = task.attachments.some((attachment) => attachment.mode === "output");

  const needsBrowser = /\b(browser|browse|website|web|open page|search online|chrome|click|navigate)\b/i.test(
    scope
  );
  if (needsBrowser && !task.browserEnabled) {
    return {
      title: "Permission needed: enable browser access",
      detail:
        "This task is asking for web or browser work, but browser automation is turned off. Enable browser access in Scope & settings, then resend the request."
    };
  }

  const needsReadAccess =
    /\b(read|open|scan|search|summari[sz]e|review|inspect|analy[sz]e|look through|from the files|from the folder|from the docs|workspace|directory|folder|document|documents|packet|pdf|docx|xlsx|pptx|slides|notes)\b/i.test(
      scope
    );
  if (needsReadAccess && !hasReadAccess) {
    return {
      title: "Permission needed: grant folder access",
      detail:
        "Codex is currently in an isolated scratch workspace and cannot see any host folders for this task. Add a reference folder to read files, or add editable/output folders if the task should also change or export files."
    };
  }

  const needsEditableAccess =
    /\b(edit|modify|rewrite|update|rename|move|delete|reorganize|organize|clean up|fix files|change files|overwrite)\b/i.test(
      scope
    );
  if (needsEditableAccess && !hasEditableAccess) {
    return {
      title: "Permission needed: grant editable folder access",
      detail:
        "This request wants to change existing files, but the task does not include any editable folders. Add an editable folder in Scope & settings, then continue."
    };
  }

  const needsOutputAccess =
    /\b(export|save to|write a file|write files|generate a pdf|generate a docx|create a pdf|create a docx|create a spreadsheet|deliverable|handoff bundle|output folder)\b/i.test(
      scope
    );
  if (needsOutputAccess && !hasOutputAccess) {
    return {
      title: "Permission needed: grant an output folder",
      detail:
        "This request needs a place to stage exported deliverables. Add an output folder so Codex can write PDFs, docs, spreadsheets, or bundles without touching host files directly."
    };
  }

  return null;
}

function shouldUseLocalRetrieval(task: TaskSpec, message: string): boolean {
  if (task.attachments.length === 0) {
    return false;
  }

  const scope = `${task.objective} ${message}`.toLowerCase();
  return /\b(read|open|scan|search|find|summari[sz]e|review|inspect|analy[sz]e|compare|extract|cite|from the files|from the docs|workspace|directory|folder|document|documents|packet|pdf|docx|xlsx|pptx|slides|notes|study|report|memo|brief|question|answer)\b/i.test(
    scope
  );
}

async function collectWorkspaceFilesFromRoot(
  taskId: string,
  taskRunId: string | undefined,
  rootPath: string,
  metadata: {
    sourceLabel: string;
    sourceKind: "project" | "attachment" | "staging";
    attachmentMode?: AttachmentMode;
  }
): Promise<ResolvedWorkspaceFile[]> {
  if (!existsSync(rootPath)) {
    return [];
  }

  const normalizedRoot = resolve(rootPath);
  const entries: ResolvedWorkspaceFile[] = [];

  async function visit(directory: string): Promise<void> {
    const children = await readdir(directory, { withFileTypes: true });
    for (const child of children) {
      const absolutePath = join(directory, child.name);
      if (child.isDirectory()) {
        await visit(absolutePath);
        continue;
      }
      if (!child.isFile()) {
        continue;
      }

      const fileStat = await stat(absolutePath);
      const relativePath = relative(normalizedRoot, absolutePath);
      entries.push({
        id: createHash("sha1")
          .update(`${taskId}:${taskRunId ?? "no-run"}:${absolutePath}`)
          .digest("hex"),
        taskId,
        taskRunId,
        absolutePath,
        rootPath: normalizedRoot,
        name: basename(absolutePath),
        relativePath,
        sourceLabel: metadata.sourceLabel,
        sourceKind: metadata.sourceKind,
        attachmentMode: metadata.attachmentMode,
        size: fileStat.size,
        modifiedAt: new Date(fileStat.mtimeMs).toISOString(),
        previewKind: inferPreviewKind(absolutePath)
      });
    }
  }

  await visit(normalizedRoot);
  return entries;
}

function shouldHideWorkspacePath(relativePath: string): boolean {
  return (
    relativePath === "manifest.json" ||
    relativePath === ".DS_Store" ||
    relativePath.startsWith(".copal/") ||
    relativePath.startsWith(".codex-cowork/") ||
    relativePath.startsWith(".codex-copal/") ||
    relativePath.startsWith(".git/") ||
    relativePath.split("/").some((segment) => segment === ".DS_Store" || segment.startsWith("._"))
  );
}

function normalizeWorkspaceReference(value: string): string {
  return decodeURIComponent(value.trim())
    .replace(/^file:\/\//, "")
    .replace(/[?#].*$/, "")
    .replace(/\\/g, "/");
}

function stripRelativePrefix(value: string): string {
  return value.replace(/^\.?\//, "");
}

function inferPreviewKind(filePath: string): PreviewKind {
  switch (extname(filePath).toLowerCase()) {
    case ".pdf":
      return "pdf";
    case ".docx":
      return "docx";
    case ".xlsx":
    case ".xls":
      return "xlsx";
    case ".html":
    case ".htm":
      return "html";
    case ".jsx":
    case ".tsx":
      return "jsx";
    case ".md":
    case ".txt":
    case ".json":
    case ".js":
    case ".mjs":
    case ".cjs":
    case ".ts":
    case ".css":
    case ".xml":
    case ".yml":
    case ".yaml":
    case ".csv":
      return "text";
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".gif":
    case ".webp":
    case ".svg":
      return "image";
    default:
      return "unsupported";
  }
}

function describeRuntimeItem(
  item: Record<string, unknown> & { type: string },
  phase: "started" | "completed"
): string | null {
  const normalizedType = item.type.toLowerCase();
  if (
    normalizedType === "agentmessage" ||
    normalizedType.includes("reasoning") ||
    normalizedType.includes("plan")
  ) {
    return null;
  }

  if (
    normalizedType.includes("subagent") ||
    normalizedType.includes("worker") ||
    (normalizedType.includes("agent") && normalizedType !== "agentmessage")
  ) {
    return phase === "started"
      ? "Spawning a focused agent to handle part of this task."
      : "A focused agent finished its part of the task.";
  }

  if (normalizedType.includes("command")) {
    const command = readFirstString(item, ["command", "cmd", "title", "description"]);
    return phase === "started"
      ? command
        ? `Running command in the staged workspace: \`${truncateForLog(command, 120)}\``
        : "Running a command in the staged workspace."
      : command
        ? `Command finished: \`${truncateForLog(command, 120)}\``
        : "Command finished inside the staged workspace.";
  }

  if (normalizedType.includes("tool")) {
    const toolName = readFirstString(item, ["toolName", "name", "title"]);
    return phase === "started"
      ? toolName
        ? `Using tool \`${truncateForLog(toolName, 80)}\` to work on the task.`
        : "Using a tool to work on the task."
      : toolName
        ? `Finished tool call: \`${truncateForLog(toolName, 80)}\``
        : "Finished a tool call.";
  }

  if (normalizedType.includes("mcp")) {
    const toolName = readFirstString(item, ["serverName", "toolName", "name"]);
    return phase === "started"
      ? toolName
        ? `Calling connector \`${truncateForLog(toolName, 80)}\`.`
        : "Calling a connector."
      : toolName
        ? `Connector call finished: \`${truncateForLog(toolName, 80)}\``
        : "Connector call finished.";
  }

  if (normalizedType.includes("file")) {
    return phase === "started"
      ? "Reviewing staged file updates inside the workspace."
      : "Recorded staged file updates for later review.";
  }

  return phase === "started"
    ? `Working on ${humanizeRuntimeType(item.type)}.`
    : null;
}

function humanizeRuntimeType(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .toLowerCase();
}

function readFirstString(
  value: Record<string, unknown> | undefined,
  keys: string[]
): string | null {
  if (!value) {
    return null;
  }

  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return null;
}

function buildCodexAgentEvent(
  item: Record<string, unknown> & { type: string; id?: string },
  phase: "started" | "completed"
): {
  agentId: string;
  status: "running" | "completed" | "failed";
  label: string;
  detail?: string;
} | null {
  const normalizedType = item.type.toLowerCase();
  if (
    !normalizedType.includes("subagent") &&
    !normalizedType.includes("worker") &&
    !(normalizedType.includes("agent") && normalizedType !== "agentmessage")
  ) {
    return null;
  }

  const label = humanizeAgentLabel(
    readFirstString(item, ["label", "role", "name", "title", "description"]) ??
      inferAgentLabelFromType(normalizedType)
  );

  return {
    agentId: typeof item.id === "string" && item.id.trim() ? item.id : randomUUID(),
    status: phase === "started" ? "running" : "completed",
    label: label || "Focused helper",
    detail:
      phase === "completed"
        ? readFirstString(item, ["summary", "result", "status", "description"]) ?? undefined
        : undefined
  };
}

function inferAgentLabelFromType(type: string): string {
  if (type.includes("browser")) {
    return "Browser helper";
  }
  if (type.includes("research")) {
    return "Research helper";
  }
  if (type.includes("review")) {
    return "Review helper";
  }
  if (type.includes("write") || type.includes("document")) {
    return "Writing helper";
  }
  return "Focused helper";
}

function humanizeAgentLabel(value: string): string {
  return value
    .trim()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function truncateForLog(value: string, length: number): string {
  return value.length > length ? `${value.slice(0, length - 3).trimEnd()}...` : value;
}

function summarizeThinkingDelta(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (!compact) {
    return "Thinking through the request";
  }
  return compact.length > 140 ? `${compact.slice(0, 137).trimEnd()}...` : compact;
}

function filterCodexStderr(chunk: string): string {
  const filtered = chunk
    .split(/\r?\n/)
    .filter((line) => {
      if (!line.trim()) {
        return false;
      }

      return !line.includes("codex_core::skills::loader: failed to stat skills entry");
    })
    .join("\n")
    .trim();

  return filtered ? `${filtered}\n` : "";
}
