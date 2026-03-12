import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  ApprovalRecord,
  ArtifactRecord,
  CreateProjectInput,
  CreateTaskInput,
  IngestionDocumentRecord,
  IngestionIndexStats,
  ProjectAttachment,
  ProjectRecord,
  TaskMessageRecord,
  TaskRunRecord,
  TaskSpec,
  TaskWorkerRecord,
  UpdateTaskInput,
  WorkspaceEvent,
  WorkspaceFileRecord
} from "@copal/shared";

type DashboardPayload = {
  vmStatus: {
    state: string;
    detail?: string;
  };
  projects: ProjectRecord[];
  tasks: TaskSpec[];
};

type TaskSheetMode = "create" | "edit";

type ThinkingState = {
  taskId: string;
  label: string;
};

type PermissionPrompt = {
  title: string;
  detail: string;
  actions: Array<{
    key: "reference" | "editable" | "output" | "browser" | "project-root";
    label: string;
  }>;
};

const emptyProjectForm: CreateProjectInput = {
  name: "",
  rootPath: ""
};

const emptyTaskForm: CreateTaskInput = {
  projectId: "",
  title: "",
  objective: "",
  attachments: [],
  browserEnabled: true,
  authMode: "chatgpt"
};

const initialPermissionPrompt: PermissionPrompt = {
  title: "Add a folder to get started",
  detail:
    "Choose the folder you want Codex to work with. You can keep each task narrow and add more folders only when you need them.",
  actions: [{ key: "project-root", label: "Add folder" }]
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {})
    }
  });

  if (!response.ok) {
    const message = await response.text();
    throw new Error(message || `Request failed for ${path}`);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

type SendMessageResponse = {
  userMessage: TaskMessageRecord;
  startedTurn: boolean;
};

type IngestionOverview = {
  stats: IngestionIndexStats;
  documents: IngestionDocumentRecord[];
};

type OpenWorkspaceLinkResponse = {
  action: "preview" | "external";
  entryId: string;
  previewKind: WorkspaceFileRecord["previewKind"];
};

type AgentStatus = "running" | "completed" | "failed";

type AgentActivity = {
  id: string;
  label: string;
  status: AgentStatus;
  detail?: string;
  updatedAt: string;
  source: "codex" | "worker";
};

function App() {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [tasks, setTasks] = useState<TaskSpec[]>([]);
  const [taskRuns, setTaskRuns] = useState<Record<string, TaskRunRecord[]>>({});
  const [workersByTask, setWorkersByTask] = useState<Record<string, TaskWorkerRecord[]>>({});
  const [agentActivityByTask, setAgentActivityByTask] = useState<Record<string, AgentActivity[]>>(
    {}
  );
  const [messagesByTask, setMessagesByTask] = useState<Record<string, TaskMessageRecord[]>>({});
  const [approvalsByRun, setApprovalsByRun] = useState<Record<string, ApprovalRecord[]>>({});
  const [artifactsByRun, setArtifactsByRun] = useState<Record<string, ArtifactRecord[]>>({});
  const [ingestionByScope, setIngestionByScope] = useState<Record<string, IngestionOverview>>({});
  const [workspaceFilesByScope, setWorkspaceFilesByScope] = useState<
    Record<string, WorkspaceFileRecord[]>
  >({});
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedWorkspaceFileId, setSelectedWorkspaceFileId] = useState<string | null>(null);
  const [focusedPreviewEntryId, setFocusedPreviewEntryId] = useState<string | null>(null);
  const [previewPaneWidth, setPreviewPaneWidth] = useState(720);
  const [isPreviewResizing, setIsPreviewResizing] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [search, setSearch] = useState("");
  const [composerDraft, setComposerDraft] = useState("");
  const [quickStartFolderPath, setQuickStartFolderPath] = useState("");
  const [quickStartPrompt, setQuickStartPrompt] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [thinkingState, setThinkingState] = useState<ThinkingState | null>(null);
  const [showInboxSheet, setShowInboxSheet] = useState(false);
  const [showProjectSheet, setShowProjectSheet] = useState(false);
  const [taskSheetMode, setTaskSheetMode] = useState<TaskSheetMode | null>(null);
  const [projectForm, setProjectForm] = useState<CreateProjectInput>(emptyProjectForm);
  const [taskForm, setTaskForm] = useState<CreateTaskInput>(emptyTaskForm);

  const threadRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const previewResizeRef = useRef(false);

  useEffect(() => {
    void refreshDashboard();
  }, []);

  useEffect(() => {
    const events = new EventSource("/api/events");
    events.onmessage = (event) => {
      const payload = JSON.parse(event.data) as WorkspaceEvent;
      void handleWorkspaceEvent(payload);
    };
    events.onerror = () => {
      events.close();
    };

    return () => {
      events.close();
    };
  }, [selectedProjectId, selectedRunId, selectedTaskId]);

  const filteredTasks = useMemo(() => {
    const normalized = search.trim().toLowerCase();
    return tasks.filter((task) => {
      const matchesProject = !selectedProjectId || task.projectId === selectedProjectId;
      const matchesSearch =
        normalized === "" ||
        task.title.toLowerCase().includes(normalized) ||
        task.objective.toLowerCase().includes(normalized);
      return matchesProject && matchesSearch;
    });
  }, [search, selectedProjectId, tasks]);

  const selectedTask = useMemo(
    () => tasks.find((task) => task.id === selectedTaskId) ?? null,
    [selectedTaskId, tasks]
  );

  const selectedProject = useMemo(
    () =>
      projects.find((project) => project.id === (selectedTask?.projectId ?? selectedProjectId)) ??
      null,
    [projects, selectedProjectId, selectedTask]
  );
  const projectNameById = useMemo(
    () =>
      Object.fromEntries(projects.map((project) => [project.id, project.name] as const)),
    [projects]
  );

  const selectedRuns = selectedTask ? taskRuns[selectedTask.id] ?? [] : [];
  useEffect(() => {
    if (!selectedTaskId) {
      return;
    }
    void loadMessages(selectedTaskId);
    void loadTaskWorkers(selectedTaskId);
  }, [selectedTaskId]);

  useEffect(() => {
    if (!selectedTask) {
      setSelectedRunId(null);
      return;
    }

    const nextRun = selectedRuns.find((run) => run.id === selectedRunId) ?? selectedRuns[0] ?? null;
    if (nextRun?.id !== selectedRunId) {
      setSelectedRunId(nextRun?.id ?? null);
    }
  }, [selectedRunId, selectedRuns, selectedTask]);

  useEffect(() => {
    if (!selectedRunId) {
      return;
    }
    void loadRunContext(selectedRunId);
  }, [selectedRunId]);

  useEffect(() => {
    if (!selectedTask) {
      setSelectedWorkspaceFileId(null);
      return;
    }
    void loadWorkspaceFiles(selectedTask.id, selectedRunId ?? undefined);
    void loadIngestionOverview(selectedTask.id, selectedRunId ?? undefined);
  }, [selectedTask, selectedRunId]);

  useEffect(() => {
    const selectedWorkspaceFiles =
      selectedTask
        ? workspaceFilesByScope[buildWorkspaceScopeKey(selectedTask.id, selectedRunId)] ?? []
        : [];

    if (selectedWorkspaceFiles.length === 0) {
      setSelectedWorkspaceFileId(null);
      setFocusedPreviewEntryId(null);
      return;
    }

    if (
      selectedWorkspaceFileId &&
      selectedWorkspaceFiles.some((entry) => entry.id === selectedWorkspaceFileId)
    ) {
      return;
    }

    const previewable =
      selectedWorkspaceFiles.find((entry) => entry.previewKind !== "unsupported") ??
      selectedWorkspaceFiles[0];
    if (previewable) {
      setSelectedWorkspaceFileId(previewable.id);
    }
  }, [selectedRunId, selectedTask, selectedWorkspaceFileId, workspaceFilesByScope]);

  useEffect(() => {
    if (!threadRef.current) {
      return;
    }
    threadRef.current.scrollTo({
      top: threadRef.current.scrollHeight,
      behavior: "smooth"
    });
  }, [selectedTaskId, selectedRunId, thinkingState, messagesByTask]);

  const selectedMessages = useMemo(() => {
    if (!selectedTask) {
      return [];
    }

    return messagesByTask[selectedTask.id] ?? [];
  }, [messagesByTask, selectedTask]);
  const visibleMessages = useMemo(
    () => selectedMessages.filter((message) => message.role !== "system"),
    [selectedMessages]
  );
  const selectedWorkers = selectedTask ? workersByTask[selectedTask.id] ?? [] : [];
  const selectedCodexAgents = selectedTask ? agentActivityByTask[selectedTask.id] ?? [] : [];
  const selectedAgentActivity = useMemo(
    () => mergeAgentActivity(selectedWorkers, selectedCodexAgents),
    [selectedCodexAgents, selectedWorkers]
  );
  const runningAgentCount = selectedAgentActivity.filter((agent) => agent.status === "running").length;

  const selectedApprovals = selectedRunId ? approvalsByRun[selectedRunId] ?? [] : [];
  const selectedArtifacts = selectedRunId ? artifactsByRun[selectedRunId] ?? [] : [];
  const selectedWorkspaceScopeKey = selectedTask
    ? buildWorkspaceScopeKey(selectedTask.id, selectedRunId)
    : null;
  const selectedIngestion = selectedWorkspaceScopeKey
    ? ingestionByScope[selectedWorkspaceScopeKey] ?? null
    : null;
  const selectedWorkspaceFiles = selectedWorkspaceScopeKey
    ? workspaceFilesByScope[selectedWorkspaceScopeKey] ?? []
    : [];
  const selectedWorkspaceFile =
    selectedWorkspaceFiles.find((entry) => entry.id === selectedWorkspaceFileId) ??
    selectedWorkspaceFiles[0] ??
    null;
  const focusedPreviewFile =
    selectedWorkspaceFiles.find((entry) => entry.id === focusedPreviewEntryId) ?? null;
  const pendingApprovals = selectedApprovals.filter((approval) => approval.status === "pending");
  const attachmentGroups = selectedTask ? groupAttachments(selectedTask.attachments) : null;
  const permissionPrompt = selectedTask
    ? buildPermissionPrompt(selectedTask, composerDraft)
    : projects.length === 0
      ? initialPermissionPrompt
      : null;
  const turnInFlight = Boolean(selectedTask && thinkingState?.taskId === selectedTask.id);
  const isPreviewFocused = Boolean(selectedTask && focusedPreviewFile);

  useEffect(() => {
    if (selectedTask || quickStartFolderPath || !selectedProject) {
      return;
    }

    setQuickStartFolderPath(selectedProject.rootPath);
  }, [quickStartFolderPath, selectedProject, selectedTask]);

  useEffect(() => {
    if (!focusedPreviewEntryId) {
      return;
    }

    if (!selectedWorkspaceFiles.some((entry) => entry.id === focusedPreviewEntryId)) {
      setFocusedPreviewEntryId(null);
    }
  }, [focusedPreviewEntryId, selectedWorkspaceFiles]);

  useEffect(() => {
    if (!isPreviewResizing) {
      return;
    }

    function handlePointerMove(event: PointerEvent) {
      const bounds = workspaceRef.current?.getBoundingClientRect();
      if (!bounds) {
        return;
      }

      const maxWidth = Math.max(420, Math.min(1100, bounds.width - 440));
      const nextWidth = Math.min(maxWidth, Math.max(420, bounds.right - event.clientX));
      setPreviewPaneWidth(nextWidth);
    }

    function stopResize() {
      previewResizeRef.current = false;
      setIsPreviewResizing(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }

    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", stopResize);

    return () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", stopResize);
    };
  }, [isPreviewResizing]);

  async function refreshDashboard() {
    try {
      const payload = await request<DashboardPayload>("/api/dashboard");
      const runs = Object.fromEntries(
        await Promise.all(
          payload.tasks.map(async (task) => [
            task.id,
            await request<TaskRunRecord[]>(`/api/tasks/${task.id}/runs`)
          ] as const)
        )
      );

      const nextTask =
        payload.tasks.find((task) => task.id === selectedTaskId) ??
        payload.tasks.find((task) => task.projectId === selectedProjectId) ??
        payload.tasks[0] ??
        null;
      const nextProjectId =
        nextTask?.projectId ?? selectedProjectId ?? payload.projects[0]?.id ?? null;
      const nextRunId =
        nextTask && runs[nextTask.id]
          ? runs[nextTask.id]?.find((run) => run.id === selectedRunId)?.id ??
            runs[nextTask.id]?.[0]?.id ??
            null
          : null;

      setError(null);
      setProjects(payload.projects);
      setTasks(payload.tasks);
      setTaskRuns(runs);
      setWorkersByTask((current) => pruneRecord(current, payload.tasks.map((task) => task.id)));
      setAgentActivityByTask((current) =>
        pruneRecord(current, payload.tasks.map((task) => task.id))
      );
      setSelectedProjectId(nextProjectId);
      setSelectedTaskId(nextTask?.id ?? null);
      setSelectedRunId(nextRunId);
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to refresh workspace");
    }
  }

  async function loadMessages(taskId: string) {
    try {
      const messages = await request<TaskMessageRecord[]>(`/api/tasks/${taskId}/messages`);
      setMessagesByTask((current) => ({
        ...current,
        [taskId]: messages
      }));
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to load conversation");
    }
  }

  async function loadTaskWorkers(taskId: string) {
    try {
      const workers = await request<TaskWorkerRecord[]>(`/api/tasks/${taskId}/workers`);
      setWorkersByTask((current) => ({
        ...current,
        [taskId]: workers
      }));
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to load helpers");
    }
  }

  async function loadRunContext(taskRunId: string) {
    try {
      const [approvals, artifacts] = await Promise.all([
        request<ApprovalRecord[]>(`/api/task-runs/${taskRunId}/approvals`),
        request<ArtifactRecord[]>(`/api/task-runs/${taskRunId}/artifacts`)
      ]);

      setApprovalsByRun((current) => ({
        ...current,
        [taskRunId]: approvals
      }));
      setArtifactsByRun((current) => ({
        ...current,
        [taskRunId]: artifacts
      }));
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to load workspace preview");
    }
  }

  async function loadWorkspaceFiles(taskId: string, taskRunId?: string) {
    try {
      const search = new URLSearchParams();
      if (taskRunId) {
        search.set("taskRunId", taskRunId);
      }

      const path = search.size
        ? `/api/tasks/${taskId}/workspace-files?${search.toString()}`
        : `/api/tasks/${taskId}/workspace-files`;
      const files = await request<WorkspaceFileRecord[]>(path);
      setWorkspaceFilesByScope((current) => ({
        ...current,
        [buildWorkspaceScopeKey(taskId, taskRunId ?? null)]: files
      }));
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to load workspace files");
    }
  }

  async function loadIngestionOverview(taskId: string, taskRunId?: string) {
    try {
      const search = new URLSearchParams();
      if (taskRunId) {
        search.set("taskRunId", taskRunId);
      }

      const path = search.size
        ? `/api/tasks/${taskId}/ingestion?${search.toString()}`
        : `/api/tasks/${taskId}/ingestion`;
      const overview = await request<IngestionOverview>(path);
      setIngestionByScope((current) => ({
        ...current,
        [buildWorkspaceScopeKey(taskId, taskRunId ?? null)]: overview
      }));
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to load context index");
    }
  }

  async function pickFolder(prompt: string): Promise<string | null> {
    try {
      setBusy("folder");
      const payload = await request<{ path: string | null }>("/api/dialogs/folder", {
        method: "POST",
        body: JSON.stringify({ prompt })
      });
      return payload.path ?? null;
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Folder chooser failed");
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function handleWorkspaceEvent(event: WorkspaceEvent) {
    switch (event.type) {
      case "connected":
        return;

      case "project.created":
      case "task.created":
      case "task.updated":
        await refreshDashboard();
        return;

      case "task.run":
        await refreshDashboard();
        if (event.taskRunId === selectedRunId || event.taskId === selectedTaskId) {
          await loadRunContext(event.taskRunId);
          await loadWorkspaceFiles(event.taskId, event.taskRunId);
          await loadIngestionOverview(event.taskId, event.taskRunId);
        }
        return;

      case "task.approval":
        if (event.taskRunId === selectedRunId) {
          await loadRunContext(event.taskRunId);
        }
        return;

      case "task.message":
        if (event.taskId === selectedTaskId) {
          await loadMessages(event.taskId);
        }
        return;

      case "task.worker":
        await loadTaskWorkers(event.taskId);
        return;

      case "task.agent":
        setAgentActivityByTask((current) => ({
          ...current,
          [event.taskId]: upsertAgentActivity(current[event.taskId] ?? [], {
            id: event.agentId,
            label: event.label,
            status: event.status,
            detail: event.detail,
            updatedAt: new Date().toISOString(),
            source: "codex"
          })
        }));
        return;

      case "codex.turn.started":
        setThinkingState({
          taskId: event.taskId,
          label: event.label
        });
        return;

      case "codex.thinking":
        setThinkingState({
          taskId: event.taskId,
          label: event.label
        });
        return;

      case "codex.message.delta":
        return;

      case "codex.message.completed":
        setThinkingState((current) =>
          current?.taskId === event.taskId ? null : current
        );
        setMessagesByTask((current) => ({
          ...current,
          [event.taskId]: upsertMessage(current[event.taskId] ?? [], event.message)
        }));
        return;

      case "codex.turn.completed":
        setThinkingState((current) =>
          current?.taskId === event.taskId ? null : current
        );
        if (event.status === "failed") {
          setError(event.error ?? "Codex could not finish this turn.");
          await loadMessages(event.taskId);
        }
        return;
    }
  }

  async function chooseFolder(field: "project-root" | ProjectAttachment["mode"]) {
    const path = await pickFolder(
      field === "project-root" ? "Choose a folder" : `Choose a ${field} folder`
    );
    if (!path) {
      return;
    }

    if (field === "project-root") {
      setProjectForm((current) => ({
        ...current,
        rootPath: path
      }));
      return;
    }

    setTaskForm((current) => ({
      ...current,
      attachments: [
        ...current.attachments,
        {
          id: crypto.randomUUID(),
          hostPath: path,
          mode: field
        }
      ]
    }));
  }

  async function chooseQuickStartFolder() {
    const path = await pickFolder("Choose a folder");
    if (!path) {
      return;
    }

    setQuickStartFolderPath(path);
    const existingProject = projects.find((project) => project.rootPath === path);
    if (existingProject) {
      setSelectedProjectId(existingProject.id);
    }
  }

  async function ensureProjectForFolder(folderPath: string) {
    const existingProject = projects.find((project) => project.rootPath === folderPath);
    if (existingProject) {
      return existingProject;
    }

    return request<ProjectRecord>("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        name: inferProjectName(folderPath),
        rootPath: folderPath
      } satisfies CreateProjectInput)
    });
  }

  async function startTaskFromPrompt(prompt: string, options?: { folderPath?: string }) {
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      throw new Error("Describe the task first.");
    }

    let projectId = selectedProjectId ?? projects[0]?.id ?? "";
    let attachmentPath: string | undefined;

    if (options?.folderPath) {
      const project = await ensureProjectForFolder(options.folderPath);
      projectId = project.id;
      attachmentPath = options.folderPath;
      setSelectedProjectId(project.id);
    }

    if (!projectId) {
      throw new Error("Choose a folder first.");
    }

    const created = await request<TaskSpec>("/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        projectId,
        title: inferTitle(trimmedPrompt),
        objective: trimmedPrompt,
        attachments: attachmentPath
          ? [
              {
                id: crypto.randomUUID(),
                hostPath: attachmentPath,
                mode: "reference"
              }
            ]
          : [],
        browserEnabled: true,
        authMode: "chatgpt"
      } satisfies CreateTaskInput)
    });

    setThinkingState({
      taskId: created.id,
      label: buildThinkingLabel(created, trimmedPrompt)
    });

    const result = await request<SendMessageResponse>(`/api/tasks/${created.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: trimmedPrompt })
    });

    setMessagesByTask((current) => ({
      ...current,
      [created.id]: [...(current[created.id] ?? []), result.userMessage]
    }));

    if (!result.startedTurn) {
      setThinkingState((current) => (current?.taskId === created.id ? null : current));
    }

    await refreshDashboard();
    setSelectedProjectId(created.projectId);
    setSelectedTaskId(created.id);
    return created;
  }

  async function grantSelectedTaskPermission(
    kind: "reference" | "editable" | "output" | "browser" | "project-root"
  ) {
    if (kind === "project-root") {
      setShowProjectSheet(true);
      return;
    }

    if (!selectedTask) {
      return;
    }

    if (kind === "browser") {
      try {
        setBusy("grant-browser");
        await request<TaskSpec>(`/api/tasks/${selectedTask.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            browserEnabled: true
          } satisfies UpdateTaskInput)
        });
        await refreshDashboard();
      } catch (caughtError) {
        setError(caughtError instanceof Error ? caughtError.message : "Failed to enable browser access");
      } finally {
        setBusy(null);
      }
      return;
    }

    const path = await pickFolder(`Choose a ${kind} folder`);
    if (!path) {
      return;
    }

    try {
      setBusy(`grant-${kind}`);
      await request<TaskSpec>(`/api/tasks/${selectedTask.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          attachments: [
            ...selectedTask.attachments,
            {
              id: crypto.randomUUID(),
              hostPath: path,
              mode: kind
            }
          ]
        } satisfies UpdateTaskInput)
      });
      await refreshDashboard();
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to grant folder access");
    } finally {
      setBusy(null);
    }
  }

  function openCreateTask() {
    const seededObjective = composerDraft.trim();
    setTaskSheetMode("create");
    setTaskForm({
      ...emptyTaskForm,
      projectId: selectedTask?.projectId ?? selectedProjectId ?? projects[0]?.id ?? "",
      title: seededObjective ? inferTitle(seededObjective) : "",
      objective: seededObjective
    });
  }

  function openEditTask(task: TaskSpec) {
    setTaskSheetMode("edit");
    setTaskForm({
      projectId: task.projectId,
      title: task.title,
      objective: task.objective,
      attachments: [...task.attachments],
      browserEnabled: task.browserEnabled,
      authMode: task.authMode,
      globalInstructionProfileId: task.globalInstructionProfileId,
      folderInstructionIds: [...task.folderInstructionIds],
      networkPolicyId: task.networkPolicyId,
      scheduleRRule: task.scheduleRRule
    });
  }

  async function handleProjectSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!projectForm.name.trim() || !projectForm.rootPath.trim()) {
      setError("Give the folder a name and choose its path.");
      return;
    }

    try {
      setBusy("create-project");
      const project = await request<ProjectRecord>("/api/projects", {
        method: "POST",
        body: JSON.stringify(projectForm)
      });
      setShowProjectSheet(false);
      setQuickStartFolderPath(project.rootPath);
      setProjectForm(emptyProjectForm);
      setSelectedProjectId(project.id);
      await refreshDashboard();
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to save folder");
    } finally {
      setBusy(null);
    }
  }

  async function handleTaskSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!taskForm.projectId || !taskForm.title?.trim() || !taskForm.objective?.trim()) {
      setError("Project, task title, and objective are required.");
      return;
    }

    try {
      setBusy("save-task");
      if (taskSheetMode === "edit" && selectedTask) {
        const updated = await request<TaskSpec>(`/api/tasks/${selectedTask.id}`, {
          method: "PATCH",
          body: JSON.stringify(taskForm satisfies UpdateTaskInput)
        });
        setSelectedTaskId(updated.id);
      } else {
        const created = await request<TaskSpec>("/api/tasks", {
          method: "POST",
          body: JSON.stringify(taskForm)
        });
        setSelectedProjectId(created.projectId);
        setSelectedTaskId(created.id);
      }
      setTaskSheetMode(null);
      setComposerDraft("");
      await refreshDashboard();
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to save task");
    } finally {
      setBusy(null);
    }
  }

  async function handleComposerSubmit(event: React.FormEvent) {
    event.preventDefault();
    const prompt = composerDraft.trim();
    if (!prompt) {
      return;
    }

    if (selectedTask) {
      try {
        setBusy("message");
        setThinkingState({
          taskId: selectedTask.id,
          label: buildThinkingLabel(selectedTask, prompt)
        });
        const result = await request<SendMessageResponse>(`/api/tasks/${selectedTask.id}/messages`, {
          method: "POST",
          body: JSON.stringify({ content: prompt })
        });
        setMessagesByTask((current) => ({
          ...current,
          [selectedTask.id]: [...(current[selectedTask.id] ?? []), result.userMessage]
        }));
        if (!result.startedTurn) {
          setThinkingState((current) =>
            current?.taskId === selectedTask.id ? null : current
          );
        }
        setComposerDraft("");
      } catch (caughtError) {
        setError(caughtError instanceof Error ? caughtError.message : "Failed to send message");
      } finally {
        setBusy(null);
      }
      return;
    }

    try {
      setBusy("quick-task");
      await startTaskFromPrompt(prompt, {
        folderPath: quickStartFolderPath.trim() || undefined
      });
      setComposerDraft("");
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to start task");
    } finally {
      setBusy(null);
    }
  }

  async function handleQuickStartSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!quickStartFolderPath.trim()) {
      setError("Choose a folder first.");
      return;
    }

    try {
      setBusy("quick-start");
      await startTaskFromPrompt(quickStartPrompt, {
        folderPath: quickStartFolderPath.trim()
      });
      setQuickStartPrompt("");
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to start task");
    } finally {
      setBusy(null);
    }
  }

  async function resolveApproval(approvalId: string, status: ApprovalRecord["status"]) {
    if (!selectedRunId) {
      return;
    }

    try {
      setBusy(`approval-${approvalId}`);
      await request<ApprovalRecord>(`/api/task-runs/${selectedRunId}/approvals/${approvalId}`, {
        method: "PATCH",
        body: JSON.stringify({ status })
      });
      await loadRunContext(selectedRunId);
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to update approval");
    } finally {
      setBusy(null);
    }
  }


  async function deleteTask(taskId: string) {
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task) {
      return;
    }

    const confirmed = window.confirm(`Delete "${task.title}"?`);
    if (!confirmed) {
      return;
    }

    try {
      setBusy(`delete-task-${taskId}`);
      await request<void>(`/api/tasks/${taskId}`, {
        method: "DELETE"
      });
      if (selectedTaskId === taskId) {
        setSelectedTaskId(null);
        setSelectedRunId(null);
        setSelectedWorkspaceFileId(null);
        setFocusedPreviewEntryId(null);
      }
      await refreshDashboard();
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to delete task");
    } finally {
      setBusy(null);
    }
  }

  async function deleteProject(projectId: string) {
    const project = projects.find((candidate) => candidate.id === projectId);
    if (!project) {
      return;
    }

    const confirmed = window.confirm(
      `Delete folder "${project.name}" and any tasks inside it?`
    );
    if (!confirmed) {
      return;
    }

    try {
      setBusy(`delete-project-${projectId}`);
      await request<void>(`/api/projects/${projectId}`, {
        method: "DELETE"
      });
      if (selectedProjectId === projectId) {
        setSelectedProjectId(null);
      }
      if (selectedTask?.projectId === projectId) {
        setSelectedTaskId(null);
        setSelectedRunId(null);
        setSelectedWorkspaceFileId(null);
        setFocusedPreviewEntryId(null);
      }
      await refreshDashboard();
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Failed to delete folder");
    } finally {
      setBusy(null);
    }
  }

  async function openWorkspaceLink(href: string) {
    if (!selectedTask) {
      return;
    }

    try {
      setBusy("open-link");
      const payload = await request<OpenWorkspaceLinkResponse>(
        `/api/tasks/${selectedTask.id}/workspace-links/open`,
        {
          method: "POST",
          body: JSON.stringify({
            href,
            taskRunId: selectedRunId ?? undefined
          })
        }
      );
      await loadWorkspaceFiles(selectedTask.id, selectedRunId ?? undefined);
      setSelectedWorkspaceFileId(payload.entryId);
      setFocusedPreviewEntryId(payload.entryId);
      setError(null);
    } catch (caughtError) {
      setError(
        caughtError instanceof Error ? caughtError.message : "Failed to open workspace link"
      );
    } finally {
      setBusy((current) => (current === "open-link" ? null : current));
    }
  }

  function startPreviewResize() {
    previewResizeRef.current = true;
    setIsPreviewResizing(true);
  }

  const workspaceClassName = [
    "workspace",
    isPreviewFocused ? "preview-open" : "",
    sidebarCollapsed ? "sidebar-collapsed" : ""
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="copal-shell">
      <div className="screen-glow screen-glow-left" />
      <div className="screen-glow screen-glow-right" />

      <header className="chrome-bar">
        <div className="chrome-left">
          <button
            className="icon-button desktop-only"
            type="button"
            onClick={() => setSidebarCollapsed((current) => !current)}
            aria-label={sidebarCollapsed ? "Show task sidebar" : "Hide task sidebar"}
            title={sidebarCollapsed ? "Show tasks" : "Hide tasks"}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              {sidebarCollapsed
                ? <polyline points="6 3 11 8 6 13" />
                : <polyline points="10 3 5 8 10 13" />}
            </svg>
          </button>
          <button
            className="icon-button mobile-only"
            type="button"
            onClick={() => setShowInboxSheet(true)}
            aria-label="Open task list"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <line x1="2" y1="4" x2="14" y2="4" />
              <line x1="2" y1="8" x2="14" y2="8" />
              <line x1="2" y1="12" x2="14" y2="12" />
            </svg>
          </button>
          <div className="brand-lockup">
            <span className="brand-mark">CoPal</span>
          </div>
        </div>

        <div className="chrome-right">
          <button
            className="secondary-button compact desktop-only"
            type="button"
            onClick={() => setShowProjectSheet(true)}
          >
            Add folder
          </button>
          <button className="compact" type="button" onClick={openCreateTask}>
            New task
          </button>
        </div>
      </header>

      {error ? (
        <div className="error-banner">
          <strong>Problem</strong>
          <span>{error}</span>
          <button className="ghost-button" type="button" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      <div
        ref={workspaceRef}
        className={workspaceClassName}
        style={
          isPreviewFocused
            ? ({ "--preview-pane-width": `${previewPaneWidth}px` } as CSSProperties)
            : undefined
        }
      >
        {!sidebarCollapsed ? (
          <aside className="sidebar-panel">
            <div className="sidebar-shell">
              <div className="sidebar-section">
                <div className="sidebar-header-row">
                  <div>
                    <span className="sidebar-kicker">Tasks</span>
                    <strong>
                      {filteredTasks.length === 1 ? "1 task" : `${filteredTasks.length} tasks`}
                    </strong>
                  </div>
                  <button
                    className="ghost-button compact"
                    type="button"
                    onClick={() => setSidebarCollapsed(true)}
                  >
                    Hide
                  </button>
                </div>
                <div className="sidebar-toolbar">
                  <button className="compact" type="button" onClick={openCreateTask}>
                    New task
                  </button>
                  <button
                    className="ghost-button compact"
                    type="button"
                    onClick={() => setShowProjectSheet(true)}
                  >
                    Add folder
                  </button>
                </div>
                <label className="sidebar-search">
                  <span>Search</span>
                  <input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Search tasks"
                  />
                </label>
                {projects.length > 0 ? (
                  <div className="sidebar-filter-block">
                    <span className="sidebar-kicker">Folders</span>
                    <div className="sidebar-project-filters">
                      <button
                        className={!selectedProjectId ? "project-chip active" : "project-chip"}
                        type="button"
                        onClick={() => setSelectedProjectId(null)}
                      >
                        All
                      </button>
                      {projects.map((project) => (
                        <button
                          key={project.id}
                          className={
                            project.id === selectedProjectId ? "project-chip active" : "project-chip"
                          }
                          type="button"
                          onClick={() => setSelectedProjectId(project.id)}
                        >
                          {project.name}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {filteredTasks.length === 0 ? (
                  <EmptyState
                    title="No matching task"
                    body="Try a different search or create a new one."
                  />
                ) : (
                  <div className="sidebar-task-list">
                    {filteredTasks.map((task) => {
                      const isActive = task.id === selectedTaskId;
                      const isWorking = thinkingState?.taskId === task.id;
                      return (
                        <button
                          key={task.id}
                          type="button"
                          className={isActive ? "sidebar-task active" : "sidebar-task"}
                          onClick={() => {
                            setSelectedTaskId(task.id);
                            setSelectedProjectId(task.projectId);
                          }}
                        >
                          <div className="sidebar-task-head">
                            <strong>{task.title}</strong>
                            {isWorking ? <span className="sidebar-task-badge">Working</span> : null}
                          </div>
                          <p>{task.objective}</p>
                          <div className="sidebar-task-meta">
                            <span>{projectNameById[task.projectId] ?? "Workspace"}</span>
                            <span>
                              {task.attachments.length === 0
                                ? "Chat only"
                                : `${task.attachments.length} folder${task.attachments.length === 1 ? "" : "s"}`}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </aside>
        ) : null}

        <section className="thread-panel">
          <div className="thread-scroll" ref={threadRef}>
            <div className="thread-transcript">
              {!selectedTask ? (
                <form className="quick-start-card" onSubmit={handleQuickStartSubmit}>
                  <p className="thread-empty-label">CoPal</p>
                  <h2>What are we working on?</h2>
                  <p>
                    Pick a folder and describe what you need. Codex will read, think, and get it done.
                  </p>
                  <div className="quick-start-fields">
                    <label className="quick-start-folder">
                      <span>Folder</span>
                      <div className="picker-row">
                        <input
                          value={quickStartFolderPath}
                          onChange={(event) => setQuickStartFolderPath(event.target.value)}
                          placeholder="/Users/jon/Documents/Course"
                        />
                        <button
                          className="secondary-button"
                          type="button"
                          onClick={() => void chooseQuickStartFolder()}
                        >
                          Browse
                        </button>
                      </div>
                    </label>
                    <label>
                      <span>Task</span>
                      <textarea
                        value={quickStartPrompt}
                        onChange={(event) => setQuickStartPrompt(event.target.value)}
                        placeholder="Summarize these docs and turn them into a clean study guide."
                      />
                    </label>
                  </div>
                  <div className="quick-start-actions">
                    <button type="submit" disabled={busy === "quick-start" || busy === "folder"}>
                      Start
                    </button>
                  </div>
                  <div className="suggestion-row">
                    {[
                      "Read everything in this folder and write a clear summary.",
                      "Organize files, clean up names, and draft a handoff memo.",
                      "Build a briefing from these docs and export it as PDF."
                    ].map((suggestion) => (
                      <button
                        key={suggestion}
                        type="button"
                        className="suggestion-pill"
                        onClick={() => setQuickStartPrompt(suggestion)}
                      >
                        {suggestion}
                      </button>
                    ))}
                  </div>
                </form>
              ) : (
                <>
                  <div className="task-brief">
                    <div className="task-brief-copy">
                      <span className="thread-context">{selectedProject?.name ?? "Workspace"}</span>
                      <h1>{selectedTask.title}</h1>
                      <p>{selectedTask.objective}</p>
                    </div>
                    <div className="task-brief-actions">
                      <button
                        className="secondary-button compact"
                        type="button"
                        onClick={() => openEditTask(selectedTask)}
                      >
                        Folders & settings
                      </button>
                      <button
                        className="secondary-button compact destructive-button"
                        type="button"
                        disabled={busy === `delete-task-${selectedTask.id}`}
                        onClick={() => void deleteTask(selectedTask.id)}
                      >
                        Delete task
                      </button>
                    </div>
                  </div>
                  {selectedAgentActivity.length > 0 ? (
                    <DelegationStrip
                      items={selectedAgentActivity}
                      runningCount={runningAgentCount}
                    />
                  ) : null}
                  {permissionPrompt ? (
                    <PermissionPromptCard
                      prompt={permissionPrompt}
                      busy={busy}
                      onGrant={(kind) => void grantSelectedTaskPermission(kind)}
                    />
                  ) : null}
                  {visibleMessages.map((message) => (
                    <ChatBubble
                      key={message.id}
                      message={message}
                      onOpenWorkspaceLink={(href) => void openWorkspaceLink(href)}
                    />
                  ))}

                  {thinkingState?.taskId === selectedTask.id ? (
                    <ThinkingBubble label={thinkingState.label} />
                  ) : null}
                </>
              )}
            </div>
          </div>

          {selectedTask ? (
            <form className="composer-shell" onSubmit={handleComposerSubmit}>
              <div className="composer-frame">
                <textarea
                  value={composerDraft}
                  onChange={(event) => setComposerDraft(event.target.value)}
                  placeholder="Follow up, clarify, or ask for changes..."
                />
                <div className="composer-bottom">
                  <div className="composer-tools">
                    <button
                      className="composer-tool"
                      type="button"
                      onClick={() => openEditTask(selectedTask)}
                      aria-label="Add folders and settings"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                        <line x1="8" y1="3" x2="8" y2="13" />
                        <line x1="3" y1="8" x2="13" y2="8" />
                      </svg>
                    </button>
                  </div>

                  <div className="composer-meta">
                    <span>codex</span>
                    <button
                      className="send-button"
                      type="submit"
                      disabled={busy === "message" || busy === "quick-task" || turnInFlight}
                      aria-label="Send message"
                    >
                      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="7" y1="12" x2="7" y2="2" />
                        <polyline points="3 6 7 2 11 6" />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
            </form>
          ) : null}
        </section>

        {isPreviewFocused ? (
          <>
            <div
              className="preview-divider"
              role="separator"
              aria-orientation="vertical"
              onPointerDown={startPreviewResize}
            />
            <aside className="focused-preview-panel">
              <div className="focused-preview-header">
                <div>
                  <span className="rail-kicker">Preview</span>
                  <strong>{focusedPreviewFile?.name}</strong>
                  {focusedPreviewFile ? (
                    <span className="focused-preview-meta">{focusedPreviewFile.relativePath}</span>
                  ) : null}
                </div>
                <button
                  className="secondary-button compact"
                  type="button"
                  onClick={() => setFocusedPreviewEntryId(null)}
                >
                  Close preview
                </button>
              </div>
              <div className="focused-preview-canvas">
                {focusedPreviewFile?.previewKind === "unsupported" ? (
                  <div className="artifact-preview-empty">
                    <strong>No inline preview</strong>
                    <span>Choose another file or open this one outside the app.</span>
                  </div>
                ) : focusedPreviewFile ? (
                  <iframe
                    title={focusedPreviewFile.name}
                    src={buildWorkspacePreviewUrl(
                      selectedTask!.id,
                      focusedPreviewFile.id,
                      selectedRunId
                    )}
                    sandbox={
                      focusedPreviewFile.previewKind === "html" ||
                      focusedPreviewFile.previewKind === "jsx"
                        ? "allow-scripts allow-forms allow-modals allow-popups"
                        : undefined
                    }
                  />
                ) : null}
              </div>
            </aside>
          </>
        ) : (
          <aside className="rail-panel">
            {selectedTask ? (
              <div className="rail-shell">
              <div className="rail-shell-head">
                <div>
                  <span className="rail-kicker">Workspace</span>
                  <strong>{selectedProject?.name ?? "Workspace"}</strong>
                </div>
                <button className="ghost-button" type="button" onClick={() => openEditTask(selectedTask)}>
                  Edit
                </button>
              </div>

              {pendingApprovals.length > 0 ? (
                <div className="rail-section">
                  <div className="rail-section-head">
                    <span>Needs your OK</span>
                    <span>{pendingApprovals.length}</span>
                  </div>
                  <div className="approval-stack">
                    {pendingApprovals.map((approval) => (
                      <div key={approval.id} className="approval-card">
                        <div>
                          <strong>{approval.title}</strong>
                          {approval.detail ? <p>{approval.detail}</p> : null}
                        </div>
                        <div className="mini-actions">
                          <button
                            className="secondary-button compact"
                            type="button"
                            disabled={busy === `approval-${approval.id}`}
                            onClick={() => void resolveApproval(approval.id, "rejected")}
                          >
                            Not now
                          </button>
                          <button
                            className="compact"
                            type="button"
                            disabled={busy === `approval-${approval.id}`}
                            onClick={() => void resolveApproval(approval.id, "approved")}
                          >
                            Continue
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {selectedAgentActivity.length > 0 ? (
                <div className="rail-section">
                  <div className="rail-section-head">
                    <span>Helpers</span>
                    <span>
                      {runningAgentCount > 0
                        ? `${runningAgentCount} working`
                        : `${selectedAgentActivity.length} recent`}
                    </span>
                  </div>
                  <div className="agent-list">
                    {selectedAgentActivity.map((agent) => (
                      <div key={`${agent.source}:${agent.id}`} className="agent-row">
                        <div className="agent-row-copy">
                          <strong>{agent.label}</strong>
                          {agent.detail ? <p>{agent.detail}</p> : null}
                        </div>
                        <span className={`agent-status ${agent.status}`}>
                          {agent.status === "running"
                            ? "Working"
                            : agent.status === "failed"
                              ? "Stopped"
                              : "Done"}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="rail-section">
                <div className="rail-section-head">
                  <span>Folders</span>
                  <span>{selectedTask.attachments.length}</span>
                </div>
                <p className="rail-note">
                  {selectedTask.attachments.length === 0
                    ? "This task can stay chat-only until it needs local files."
                    : `Codex can use ${selectedTask.attachments.length} folder${
                        selectedTask.attachments.length === 1 ? "" : "s"
                      } for this task.`}
                </p>
                {selectedIngestion?.stats.documentsIndexed ? (
                  <p className="rail-note">
                    Ready to search across {selectedIngestion.stats.documentsIndexed} indexed file
                    {selectedIngestion.stats.documentsIndexed === 1 ? "" : "s"}.
                  </p>
                ) : null}
                {attachmentGroups && selectedTask.attachments.length > 0 ? (
                  <>
                    <div className="context-pills">
                      {attachmentGroups.reference.length > 0 ? (
                        <span className="scope-chip reference">
                          {attachmentGroups.reference.length} read
                        </span>
                      ) : null}
                      {attachmentGroups.editable.length > 0 ? (
                        <span className="scope-chip editable">
                          {attachmentGroups.editable.length} edit
                        </span>
                      ) : null}
                      {attachmentGroups.output.length > 0 ? (
                        <span className="scope-chip output">
                          {attachmentGroups.output.length} save
                        </span>
                      ) : null}
                    </div>
                    <div className="folder-stack">
                      {selectedTask.attachments.map((attachment) => (
                        <div key={attachment.id} className="folder-row">
                          <span className={`scope-chip ${attachment.mode}`}>
                            {attachmentModeLabel(attachment.mode)}
                          </span>
                          <span className="folder-path">{attachment.hostPath}</span>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <div className="rail-empty">No folders added yet.</div>
                )}
              </div>

              <div className="rail-section">
                <div className="rail-section-head">
                  <span>Files</span>
                  <span>{selectedWorkspaceFiles.length}</span>
                </div>
                {selectedWorkspaceFiles.length === 0 ? (
                  <div className="rail-empty">No files are in this task yet.</div>
                ) : (
                  <div className="rail-list rail-file-list">
                    {selectedWorkspaceFiles.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        className={
                          entry.id === selectedWorkspaceFileId
                            ? "rail-list-item rail-file-item active"
                            : "rail-list-item rail-file-item"
                        }
                        onClick={() => {
                          setSelectedWorkspaceFileId(entry.id);
                          setFocusedPreviewEntryId(entry.id);
                        }}
                      >
                        <div className={`rail-item-icon ${entry.sourceKind}`}>
                          {previewGlyph(entry.previewKind)}
                        </div>
                        <div className="rail-item-copy">
                          <strong>{entry.name}</strong>
                          <span>{entry.relativePath}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="rail-section">
                <div className="rail-section-head">
                  <span>Preview</span>
                  <span>{selectedWorkspaceFile?.previewKind ?? "none"}</span>
                </div>
                {selectedWorkspaceFile ? (
                  <div className="artifact-preview-card">
                    <div className="artifact-preview-head">
                      <div>
                        <strong>{selectedWorkspaceFile.name}</strong>
                        <span>{selectedWorkspaceFile.relativePath}</span>
                      </div>
                    </div>
                    <div className="artifact-preview-frame">
                      {selectedWorkspaceFile.previewKind === "unsupported" ? (
                        <div className="artifact-preview-empty">
                          <strong>No inline preview</strong>
                          <span>Choose another file or open it from the chat.</span>
                        </div>
                      ) : (
                        <iframe
                          title={selectedWorkspaceFile.name}
                          src={buildWorkspacePreviewUrl(
                            selectedTask.id,
                            selectedWorkspaceFile.id,
                            selectedRunId
                          )}
                          sandbox={
                            selectedWorkspaceFile.previewKind === "html" ||
                            selectedWorkspaceFile.previewKind === "jsx"
                              ? "allow-scripts allow-forms allow-modals allow-popups"
                              : undefined
                          }
                        />
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="rail-empty">Choose a file to preview it here.</div>
                )}
              </div>

              {selectedArtifacts.length > 0 ? (
                <div className="rail-section">
                  <div className="rail-section-head">
                    <span>Deliverables</span>
                    <span>{selectedArtifacts.length}</span>
                  </div>
                  <div className="artifact-list">
                    {selectedArtifacts.map((artifact) => (
                      <div key={artifact.id} className="artifact-row">
                        <div>
                          <strong>{artifact.type.toUpperCase()}</strong>
                          <p>{artifact.guestPath}</p>
                        </div>
                        <span className="artifact-status">{artifact.status}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              </div>
            ) : (
              <div className="rail-card rail-empty-card">
                <div className="rail-card-head">
                  <span>Workspace</span>
                </div>
                <p>Pick a task to see its folders, files, preview, and any deliverables here.</p>
              </div>
            )}
          </aside>
        )}
      </div>

      {showInboxSheet ? (
        <Sheet
          title="Tasks"
          subtitle="Switch tasks or narrow by folder."
          onClose={() => setShowInboxSheet(false)}
        >
          <div className="sheet-form">
            <label>
              <span>Search</span>
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search tasks"
              />
            </label>

            <div className="project-chip-row">
              <button
                className={!selectedProjectId ? "project-chip active" : "project-chip"}
                type="button"
                onClick={() => setSelectedProjectId(null)}
              >
                All
              </button>
              {projects.map((project) => (
                <button
                  key={project.id}
                  className={project.id === selectedProjectId ? "project-chip active" : "project-chip"}
                  type="button"
                  onClick={() => setSelectedProjectId(project.id)}
                >
                  {project.name}
                </button>
              ))}
            </div>

            <div className="sheet-task-list">
              {filteredTasks.length === 0 ? (
                <EmptyState title="No matching task" body="Try a different search or create a new task." />
              ) : (
                filteredTasks.map((task) => {
                  return (
                    <button
                      key={task.id}
                      type="button"
                      className={task.id === selectedTaskId ? "sheet-task active" : "sheet-task"}
                      onClick={() => {
                        setSelectedTaskId(task.id);
                        setSelectedProjectId(task.projectId);
                        setShowInboxSheet(false);
                      }}
                    >
                      <div className="sheet-task-head">
                        <strong>{task.title}</strong>
                        {thinkingState?.taskId === task.id ? (
                          <span className="sidebar-task-badge">Working</span>
                        ) : null}
                      </div>
                      <p>{task.objective}</p>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </Sheet>
      ) : null}

      {showProjectSheet ? (
        <Sheet
          title="Add a folder"
          subtitle="Choose a folder once, then use it only in the tasks that need it."
          onClose={() => setShowProjectSheet(false)}
        >
          <form className="sheet-form" onSubmit={handleProjectSubmit}>
            <label>
              <span>Name</span>
              <input
                value={projectForm.name}
                onChange={(event) =>
                  setProjectForm((current) => ({ ...current, name: event.target.value }))
                }
                placeholder="Accounting"
              />
            </label>

            <label>
              <span>Folder path</span>
              <div className="picker-row">
                <input
                  value={projectForm.rootPath}
                  onChange={(event) =>
                    setProjectForm((current) => ({ ...current, rootPath: event.target.value }))
                  }
                  placeholder="/Users/jon/Documents/Accounting"
                />
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => void chooseFolder("project-root")}
                >
                  Browse
                </button>
              </div>
            </label>

            {projects.length > 0 ? (
              <section className="scope-editor">
                <div className="scope-editor-head">
                <div>
                  <p className="sheet-kicker">Existing folders</p>
                  <h3>Folders</h3>
                </div>
              </div>
                <div className="sheet-attachment-list">
                  {projects.map((project) => (
                    <div key={project.id} className="sheet-attachment">
                      <div>
                        <strong>{project.name}</strong>
                        <code>{project.rootPath}</code>
                      </div>
                      <button
                        className="ghost-button destructive-text"
                        type="button"
                        disabled={busy === `delete-project-${project.id}`}
                        onClick={() => void deleteProject(project.id)}
                      >
                        Delete
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            <div className="sheet-actions">
              <button className="secondary-button" type="button" onClick={() => setShowProjectSheet(false)}>
                Cancel
              </button>
              <button type="submit" disabled={busy === "create-project"}>
                Save folder
              </button>
            </div>
          </form>
        </Sheet>
      ) : null}

      {taskSheetMode ? (
        <Sheet
          title={taskSheetMode === "create" ? "New task" : "Task details"}
          subtitle="Keep this simple. Only add folders or web access when the task needs them."
          onClose={() => setTaskSheetMode(null)}
        >
          <form className="sheet-form" onSubmit={handleTaskSubmit}>
            <div className="sheet-grid">
              <label>
                <span>Folder</span>
                <select
                  value={taskForm.projectId}
                  onChange={(event) =>
                    setTaskForm((current) => ({ ...current, projectId: event.target.value }))
                  }
                >
                  <option value="">Select a folder</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <span>Sign-in</span>
                <select
                  value={taskForm.authMode}
                  onChange={(event) =>
                    setTaskForm((current) => ({
                      ...current,
                      authMode: event.target.value as CreateTaskInput["authMode"]
                    }))
                  }
                >
                  <option value="chatgpt">Use ChatGPT</option>
                  <option value="api_key">Use an API key</option>
                </select>
              </label>
            </div>

            <label>
              <span>Task title</span>
              <input
                value={taskForm.title}
                onChange={(event) =>
                  setTaskForm((current) => ({ ...current, title: event.target.value }))
                }
                placeholder="Prepare a study guide"
              />
            </label>

            <label>
              <span>Brief</span>
              <textarea
                value={taskForm.objective}
                onChange={(event) =>
                  setTaskForm((current) => ({ ...current, objective: event.target.value }))
                }
                placeholder="Summarize the local material and turn it into a clear deliverable."
              />
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={taskForm.browserEnabled ?? false}
                onChange={(event) =>
                  setTaskForm((current) => ({
                    ...current,
                    browserEnabled: event.target.checked
                  }))
                }
              />
              <span>Allow web browsing for this task</span>
            </label>

            <section className="scope-editor">
              <div className="scope-editor-head">
                <div>
                  <p className="sheet-kicker">Folders this task can use</p>
                  <h3>Access</h3>
                </div>
                <div className="scope-editor-actions">
                  <button className="secondary-button compact" type="button" onClick={() => void chooseFolder("reference")}>
                    Add to read
                  </button>
                  <button className="secondary-button compact" type="button" onClick={() => void chooseFolder("editable")}>
                    Add to edit
                  </button>
                  <button className="secondary-button compact" type="button" onClick={() => void chooseFolder("output")}>
                    Add save folder
                  </button>
                </div>
              </div>

              <div className="sheet-attachment-list">
                {taskForm.attachments.length === 0 ? (
                  <EmptyState
                    title="No folders attached"
                    body="You can start with a prompt alone, then add folders if the task needs them."
                  />
                ) : (
                  taskForm.attachments.map((attachment) => (
                    <div key={attachment.id} className="sheet-attachment">
                      <div>
                        <span className={`scope-chip ${attachment.mode}`}>
                          {attachmentModeLabel(attachment.mode)}
                        </span>
                        <code>{attachment.hostPath}</code>
                      </div>
                      <button
                        className="ghost-button"
                        type="button"
                        onClick={() =>
                          setTaskForm((current) => ({
                            ...current,
                            attachments: current.attachments.filter(
                              (candidate) => candidate.id !== attachment.id
                            )
                          }))
                        }
                      >
                        Remove
                      </button>
                    </div>
                  ))
                )}
              </div>
            </section>

            <div className="sheet-actions">
              <button className="secondary-button" type="button" onClick={() => setTaskSheetMode(null)}>
                Cancel
              </button>
              <button type="submit" disabled={busy === "save-task"}>
                {taskSheetMode === "create" ? "Create task" : "Save changes"}
              </button>
            </div>
          </form>
        </Sheet>
      ) : null}
    </div>
  );
}

function inferTitle(value: string): string {
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned) {
    return "";
  }

  const base = cleaned.replace(/[.?!].*$/, "").split(" ").slice(0, 7).join(" ");
  return base.charAt(0).toUpperCase() + base.slice(1);
}

function inferProjectName(folderPath: string): string {
  const trimmed = folderPath.trim().replace(/\/+$/, "");
  const lastSegment = trimmed.split("/").filter(Boolean).pop();
  return lastSegment || "Workspace";
}

function buildThinkingLabel(task: TaskSpec, prompt: string): string {
  if (/pdf|docx|report|memo|summary|study/i.test(prompt)) {
    return "Pulling together the best version";
  }
  if (/folder|file|scope|attach|editable|reference|output/i.test(prompt)) {
    return "Checking the right folders";
  }
  return task.browserEnabled ? "Thinking through the request" : "Working on it";
}

function buildPermissionPrompt(task: TaskSpec, draft: string): PermissionPrompt | null {
  const scope = `${task.objective} ${draft}`.toLowerCase();
  const hasReadAccess = task.attachments.length > 0;
  const hasEditableAccess = task.attachments.some((attachment) => attachment.mode === "editable");
  const hasOutputAccess = task.attachments.some((attachment) => attachment.mode === "output");
  const needsReadAccess =
    /\b(read|open|scan|search|summari[sz]e|review|inspect|analy[sz]e|look through|from the files|from the folder|from the docs|workspace|directory|folder|document|documents|packet|pdf|docx|xlsx|pptx|slides|notes)\b/i.test(
      scope
    );

  const needsBrowser = /\b(browser|browse|website|web|open page|search online|chrome|click|navigate)\b/i.test(
    scope
  );
  if (needsBrowser && !task.browserEnabled) {
    return {
      title: "Web access is off",
      detail:
        "This task looks like it needs the web. Turn web access on before Codex continues.",
      actions: [{ key: "browser", label: "Allow web access" }]
    };
  }

  if (!hasReadAccess && needsReadAccess) {
    return {
      title: "Codex needs a folder first",
      detail:
        "Add the folder you want Codex to read. If it also needs to change files or save deliverables, you can add those folders too.",
      actions: [
        { key: "reference", label: "Add a folder to read" },
        { key: "editable", label: "Add a folder to edit" },
        { key: "output", label: "Choose where to save" }
      ]
    };
  }

  const needsEditableAccess =
    /\b(edit|modify|rewrite|update|rename|move|delete|reorganize|organize|clean up|fix files|change files|overwrite)\b/i.test(
      scope
    );
  if (needsEditableAccess && !hasEditableAccess) {
    return {
      title: "Codex can read, but it can’t edit yet",
      detail:
        "Add a folder it can edit before asking it to rename, reorganize, or update files.",
      actions: [{ key: "editable", label: "Add a folder to edit" }]
    };
  }

  const needsOutputAccess =
    /\b(export|save to|write a file|write files|generate a pdf|generate a docx|create a pdf|create a docx|create a spreadsheet|deliverable|handoff bundle|output folder)\b/i.test(
      scope
    );
  if (needsOutputAccess && !hasOutputAccess) {
    return {
      title: "Codex needs a save location",
      detail:
        "Choose where finished files should go before asking for exports or deliverables.",
      actions: [{ key: "output", label: "Choose where to save" }]
    };
  }

  return null;
}

function groupAttachments(attachments: ProjectAttachment[]) {
  return {
    reference: attachments.filter((attachment) => attachment.mode === "reference"),
    editable: attachments.filter((attachment) => attachment.mode === "editable"),
    output: attachments.filter((attachment) => attachment.mode === "output")
  };
}

function attachmentModeLabel(mode: ProjectAttachment["mode"]) {
  switch (mode) {
    case "reference":
      return "Read";
    case "editable":
      return "Edit";
    case "output":
      return "Save";
  }
}

function formatWorkerLabel(role: string) {
  return role
    .split(/[-_]/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function buildWorkspaceScopeKey(taskId: string, runId: string | null) {
  return `${taskId}:${runId ?? "no-run"}`;
}

function buildWorkspacePreviewUrl(taskId: string, entryId: string, runId: string | null) {
  const search = new URLSearchParams();
  if (runId) {
    search.set("taskRunId", runId);
  }
  return search.size
    ? `/api/tasks/${taskId}/workspace-files/${entryId}/preview?${search.toString()}`
    : `/api/tasks/${taskId}/workspace-files/${entryId}/preview`;
}

function previewGlyph(kind: WorkspaceFileRecord["previewKind"]) {
  switch (kind) {
    case "pdf":
      return "PDF";
    case "docx":
      return "DOC";
    case "xlsx":
      return "XLS";
    case "html":
      return "HTML";
    case "jsx":
      return "JSX";
    case "image":
      return "IMG";
    case "text":
      return "TXT";
    default:
      return "FILE";
  }
}

function ChatBubble({
  message,
  onOpenWorkspaceLink
}: {
  message: TaskMessageRecord;
  onOpenWorkspaceLink: (href: string) => void;
}) {
  return (
    <article
      className={
        message.role === "user"
          ? "chat-bubble user"
          : message.role === "system"
            ? "chat-bubble system"
            : "chat-bubble assistant"
      }
    >
      <div className="chat-meta">
        <span className="chat-label">
          {message.role === "user" ? "You" : message.role === "system" ? "Runtime" : "Codex"}
        </span>
        <span className="chat-time">{formatDate(message.createdAt)}</span>
      </div>
      {message.role === "assistant" ? (
        <MarkdownMessage content={message.content} onOpenWorkspaceLink={onOpenWorkspaceLink} />
      ) : (
        <p className="plain-message">{message.content}</p>
      )}
    </article>
  );
}

function ThinkingBubble({ label }: { label: string }) {
  return (
    <article className="thinking-bubble">
      <div className="thinking-spinner" />
      <div>
        <span className="chat-label">Codex</span>
        <p>{label}</p>
      </div>
    </article>
  );
}

function PermissionPromptCard({
  prompt,
  busy,
  onGrant
}: {
  prompt: PermissionPrompt;
  busy: string | null;
  onGrant: (kind: PermissionPrompt["actions"][number]["key"]) => void;
}) {
  return (
    <article className="permission-card">
      <div className="chat-meta">
        <span className="chat-label">Permissions</span>
      </div>
      <div className="permission-card-copy">
        <strong>{prompt.title}</strong>
        <p>{prompt.detail}</p>
      </div>
      <div className="permission-actions">
        {prompt.actions.map((action) => (
          <button
            key={action.key}
            className="secondary-button compact"
            type="button"
            disabled={busy === `grant-${action.key}` || busy === "folder" || busy === "grant-browser"}
            onClick={() => onGrant(action.key)}
          >
            {action.label}
          </button>
        ))}
      </div>
    </article>
  );
}

function DelegationStrip({
  items,
  runningCount
}: {
  items: AgentActivity[];
  runningCount: number;
}) {
  const lead = items[0];
  if (!lead) {
    return null;
  }

  return (
    <section className="delegation-strip">
      <div className="delegation-strip-head">
        <div>
          <span className="chat-label">Codex delegation</span>
          <strong>
            {runningCount > 0
              ? `Using ${runningCount} helper${runningCount === 1 ? "" : "s"} right now`
              : "Finished parallel help"}
          </strong>
        </div>
        <span className={`agent-status ${lead.status}`}>
          {lead.status === "running" ? "Working" : lead.status === "failed" ? "Stopped" : "Done"}
        </span>
      </div>
      <div className="delegation-list">
        {items.slice(0, 4).map((item) => (
          <div key={`${item.source}:${item.id}`} className="delegation-item">
            <strong>{item.label}</strong>
            {item.detail ? <p>{item.detail}</p> : null}
          </div>
        ))}
      </div>
    </section>
  );
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="empty-state">
      <strong>{title}</strong>
      <span>{body}</span>
    </div>
  );
}

function upsertMessage(messages: TaskMessageRecord[], nextMessage: TaskMessageRecord) {
  const withoutExisting = messages.filter((message) => message.id !== nextMessage.id);
  return [...withoutExisting, nextMessage].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt)
  );
}

function upsertAgentActivity(current: AgentActivity[], next: AgentActivity) {
  const withoutExisting = current.filter(
    (item) => item.id !== next.id || item.source !== next.source
  );
  return [...withoutExisting, next].sort(compareAgentActivity);
}

function mergeAgentActivity(
  workers: TaskWorkerRecord[],
  codexAgents: AgentActivity[]
): AgentActivity[] {
  const workerItems: AgentActivity[] = workers.map((worker) => ({
    id: worker.id,
    label: formatWorkerLabel(worker.role),
    status:
      worker.status === "queued" || worker.status === "running"
        ? "running"
        : worker.status === "failed"
          ? "failed"
          : "completed",
    detail: worker.summary ?? worker.objective,
    updatedAt: worker.updatedAt,
    source: "worker"
  }));

  return [...workerItems, ...codexAgents].sort(compareAgentActivity);
}

function compareAgentActivity(left: AgentActivity, right: AgentActivity) {
  const statusWeight = (status: AgentStatus) =>
    status === "running" ? 0 : status === "failed" ? 1 : 2;
  return (
    statusWeight(left.status) - statusWeight(right.status) ||
    right.updatedAt.localeCompare(left.updatedAt)
  );
}

function pruneRecord<T>(record: Record<string, T>, allowedKeys: string[]) {
  const allowed = new Set(allowedKeys);
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => allowed.has(key))
  ) as Record<string, T>;
}

function MarkdownMessage({
  content,
  onOpenWorkspaceLink
}: {
  content: string;
  onOpenWorkspaceLink: (href: string) => void;
}) {
  return (
    <div className="markdown-message">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children, href }) => {
            const normalizedHref = href?.trim() ?? "";
            if (!normalizedHref) {
              return <span>{children}</span>;
            }

            if (isExternalLink(normalizedHref)) {
              return (
                <a
                  href={normalizedHref}
                  target="_blank"
                  rel="noreferrer"
                  className="message-link external"
                >
                  {children}
                </a>
              );
            }

            return (
              <a
                href={normalizedHref}
                className="message-link local"
                onClick={(event) => {
                  event.preventDefault();
                  onOpenWorkspaceLink(normalizedHref);
                }}
              >
                {children}
              </a>
            );
          },
          p: ({ children }) => <p>{children}</p>,
          ul: ({ children }) => <ul>{children}</ul>,
          ol: ({ children }) => <ol>{children}</ol>,
          li: ({ children }) => <li>{children}</li>,
          strong: ({ children }) => <strong>{children}</strong>,
          em: ({ children }) => <em>{children}</em>,
          code: ({ children, className }) =>
            className ? (
              <code className={className}>{children}</code>
            ) : (
              <code>{children}</code>
            ),
          pre: ({ children }) => <pre>{children}</pre>,
          h1: ({ children }) => <h1>{children}</h1>,
          h2: ({ children }) => <h2>{children}</h2>,
          h3: ({ children }) => <h3>{children}</h3>,
          blockquote: ({ children }) => <blockquote>{children}</blockquote>
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

function isExternalLink(href: string) {
  return /^(https?:)?\/\//i.test(href) || /^(mailto|tel):/i.test(href);
}

function Sheet({
  title,
  subtitle,
  children,
  onClose
}: {
  title: string;
  subtitle: string;
  children: React.ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet-panel" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-head">
          <div>
            <p className="sheet-kicker">CoPal</p>
            <h2>{title}</h2>
            <p className="sheet-subtitle">{subtitle}</p>
          </div>
          <button className="secondary-button compact" type="button" onClick={onClose}>
            Close
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

export default App;
