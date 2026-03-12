import { useEffect, useMemo, useState } from "react";
import type {
  CreateTaskInput,
  DiffPreview,
  ProjectAttachment,
  ProjectRecord,
  TaskRunRecord,
  TaskSpec,
  VmStatus
} from "@copal/shared";
import { summarizeDiff } from "@copal/shared";

const defaultVmStatus: VmStatus = {
  state: "stopped",
  detail: "VM status not loaded yet."
};

function App() {
  const [vmStatus, setVmStatus] = useState<VmStatus>(defaultVmStatus);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [tasks, setTasks] = useState<TaskSpec[]>([]);
  const [taskRuns, setTaskRuns] = useState<Record<string, TaskRunRecord[]>>({});
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [diffPreview, setDiffPreview] = useState<DiffPreview | null>(null);
  const [projectForm, setProjectForm] = useState({ name: "", rootPath: "" });
  const [taskForm, setTaskForm] = useState<CreateTaskInput>({
    projectId: "",
    title: "",
    objective: "",
    attachments: [],
    browserEnabled: false,
    authMode: "chatgpt"
  });

  const selectedTask = useMemo(
    () => tasks.find((task) => task.id === selectedTaskId) ?? null,
    [selectedTaskId, tasks]
  );
  const selectedRuns = selectedTaskId ? taskRuns[selectedTaskId] ?? [] : [];

  useEffect(() => {
    void bootstrap();
  }, []);

  async function bootstrap() {
    await window.copalApi.bootstrap();
    await Promise.all([refreshVmStatus(), refreshProjects(), refreshTasks()]);
  }

  async function refreshVmStatus() {
    setVmStatus(await window.copalApi.getVmStatus());
  }

  async function refreshProjects() {
    const nextProjects = await window.copalApi.listProjects();
    setProjects(nextProjects);
    setTaskForm((current) => ({
      ...current,
      projectId: current.projectId || nextProjects[0]?.id || ""
    }));
  }

  async function refreshTasks() {
    const nextTasks = await window.copalApi.listTasks();
    setTasks(nextTasks);
    if (!selectedTaskId && nextTasks[0]) {
      setSelectedTaskId(nextTasks[0].id);
    }

    const runEntries = await Promise.all(
      nextTasks.map(async (task) => [task.id, await window.copalApi.listTaskRuns(task.id)] as const)
    );
    setTaskRuns(Object.fromEntries(runEntries));
  }

  async function handleCreateProject(event: React.FormEvent) {
    event.preventDefault();
    if (!projectForm.name || !projectForm.rootPath) {
      return;
    }
    await window.copalApi.createProject(projectForm);
    setProjectForm({ name: "", rootPath: "" });
    await refreshProjects();
  }

  async function handleCreateTask(event: React.FormEvent) {
    event.preventDefault();
    if (!taskForm.projectId || !taskForm.title || !taskForm.objective) {
      return;
    }
    const created = await window.copalApi.createTask(taskForm);
    setTaskForm({
      projectId: created.projectId,
      title: "",
      objective: "",
      attachments: [],
      browserEnabled: false,
      authMode: "chatgpt"
    });
    await refreshTasks();
    setSelectedTaskId(created.id);
  }

  async function pickProjectRoot() {
    const folder = await window.copalApi.pickFolder();
    if (folder) {
      setProjectForm((current) => ({ ...current, rootPath: folder }));
    }
  }

  async function addAttachment(mode: ProjectAttachment["mode"]) {
    const folder = await window.copalApi.pickFolder();
    if (!folder) {
      return;
    }
    setTaskForm((current) => ({
      ...current,
      attachments: [
        ...current.attachments,
        {
          id: crypto.randomUUID(),
          hostPath: folder,
          mode
        }
      ]
    }));
  }

  async function prepareRun(taskId: string) {
    const run = await window.copalApi.prepareTaskRun(taskId);
    setSelectedRunId(run.id);
    await refreshTasks();
    const nextPreview = await window.copalApi.previewTaskDiff(run.id);
    setDiffPreview(nextPreview);
  }

  async function loadDiff(taskRunId: string) {
    setSelectedRunId(taskRunId);
    setDiffPreview(await window.copalApi.previewTaskDiff(taskRunId));
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="panel">
          <div className="panel-header">
            <span className="eyebrow">VM Status</span>
            <button className="ghost" onClick={() => void refreshVmStatus()}>
              Refresh
            </button>
          </div>
          <div className={`status-badge status-${vmStatus.state}`}>{vmStatus.state}</div>
          <p>{vmStatus.detail}</p>
          {vmStatus.helperBinary ? <code>{vmStatus.helperBinary}</code> : null}
        </div>

        <form className="panel" onSubmit={handleCreateProject}>
          <div className="panel-header">
            <span className="eyebrow">New Project</span>
          </div>
          <label>
            <span>Name</span>
            <input
              value={projectForm.name}
              onChange={(event) =>
                setProjectForm((current) => ({ ...current, name: event.target.value }))
              }
              placeholder="Operations folder"
            />
          </label>
          <label>
            <span>Root Path</span>
            <div className="inline-row">
              <input
                value={projectForm.rootPath}
                onChange={(event) =>
                  setProjectForm((current) => ({ ...current, rootPath: event.target.value }))
                }
                placeholder="/Users/you/Documents/ops"
              />
              <button type="button" className="ghost" onClick={() => void pickProjectRoot()}>
                Pick
              </button>
            </div>
          </label>
          <button type="submit">Create Project</button>
        </form>

        <div className="panel">
          <div className="panel-header">
            <span className="eyebrow">Projects</span>
          </div>
          <ul className="list">
            {projects.map((project) => (
              <li key={project.id}>
                <strong>{project.name}</strong>
                <span>{project.rootPath}</span>
              </li>
            ))}
          </ul>
        </div>
      </aside>

      <main className="main-grid">
        <section className="panel">
          <div className="panel-header">
            <span className="eyebrow">New Task</span>
          </div>
          <form className="task-form" onSubmit={handleCreateTask}>
            <label>
              <span>Project</span>
              <select
                value={taskForm.projectId}
                onChange={(event) =>
                  setTaskForm((current) => ({ ...current, projectId: event.target.value }))
                }
              >
                <option value="">Select a project</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Title</span>
              <input
                value={taskForm.title}
                onChange={(event) =>
                  setTaskForm((current) => ({ ...current, title: event.target.value }))
                }
                placeholder="Reorganize Q1 reports"
              />
            </label>
            <label>
              <span>Objective</span>
              <textarea
                value={taskForm.objective}
                onChange={(event) =>
                  setTaskForm((current) => ({ ...current, objective: event.target.value }))
                }
                placeholder="Group PDFs by client, generate an executive summary, and draft a handoff memo."
              />
            </label>
            <div className="inline-row">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={taskForm.browserEnabled}
                  onChange={(event) =>
                    setTaskForm((current) => ({
                      ...current,
                      browserEnabled: event.target.checked
                    }))
                  }
                />
                <span>Browser enabled</span>
              </label>
              <label>
                <span>Auth</span>
                <select
                  value={taskForm.authMode}
                  onChange={(event) =>
                    setTaskForm((current) => ({
                      ...current,
                      authMode: event.target.value as CreateTaskInput["authMode"]
                    }))
                  }
                >
                  <option value="chatgpt">ChatGPT</option>
                  <option value="api_key">API Key</option>
                </select>
              </label>
            </div>
            <div className="attachment-box">
              <div className="panel-header compact">
                <span className="eyebrow">Attachments</span>
                <div className="inline-row">
                  <button type="button" className="ghost" onClick={() => void addAttachment("reference")}>
                    Add Reference
                  </button>
                  <button type="button" className="ghost" onClick={() => void addAttachment("editable")}>
                    Add Editable
                  </button>
                  <button type="button" className="ghost" onClick={() => void addAttachment("output")}>
                    Add Output
                  </button>
                </div>
              </div>
              <ul className="list">
                {taskForm.attachments.map((attachment) => (
                  <li key={attachment.id}>
                    <strong>{attachment.mode}</strong>
                    <span>{attachment.hostPath}</span>
                  </li>
                ))}
              </ul>
            </div>
            <button type="submit">Create Task</button>
          </form>
        </section>

        <section className="panel">
          <div className="panel-header">
            <span className="eyebrow">Tasks</span>
          </div>
          <div className="task-list">
            {tasks.map((task) => (
              <button
                key={task.id}
                className={`task-card ${task.id === selectedTaskId ? "selected" : ""}`}
                onClick={() => setSelectedTaskId(task.id)}
              >
                <strong>{task.title}</strong>
                <span>{task.objective}</span>
                <small>
                  {task.attachments.length} attachment{task.attachments.length === 1 ? "" : "s"}
                </small>
              </button>
            ))}
          </div>
        </section>

        <section className="panel detail-panel">
          {selectedTask ? (
            <>
              <div className="panel-header">
                <div>
                  <span className="eyebrow">Selected Task</span>
                  <h2>{selectedTask.title}</h2>
                </div>
                <button onClick={() => void prepareRun(selectedTask.id)}>Prepare Run</button>
              </div>
              <p>{selectedTask.objective}</p>
              <div className="chip-row">
                {selectedTask.attachments.map((attachment) => (
                  <span key={attachment.id} className={`chip chip-${attachment.mode}`}>
                    {attachment.mode}: {attachment.hostPath}
                  </span>
                ))}
              </div>
              <div className="subgrid">
                <div>
                  <h3>Runs</h3>
                  <ul className="list">
                    {selectedRuns.map((run) => (
                      <li key={run.id}>
                        <button
                          className={`run-link ${run.id === selectedRunId ? "selected" : ""}`}
                          onClick={() => void loadDiff(run.id)}
                        >
                          <strong>{run.status}</strong>
                          <span>{run.stagingPath}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
                <div>
                  <h3>Diff Preview</h3>
                  {diffPreview ? (
                    <>
                      <div className="summary-grid">
                        {Object.entries(summarizeDiff(diffPreview)).map(([kind, count]) => (
                          <div key={kind} className="summary-card">
                            <strong>{count}</strong>
                            <span>{kind}</span>
                          </div>
                        ))}
                      </div>
                      <ul className="list diff-list">
                        {diffPreview.operations.map((operation) => (
                          <li key={operation.id} className={operation.stale ? "stale" : ""}>
                            <strong>{operation.kind}</strong>
                            <span>
                              {operation.targetPath || operation.sourcePath || operation.relativePath}
                            </span>
                            {operation.sourcePath && operation.targetPath && operation.kind === "move" ? (
                              <small>
                                {operation.sourcePath} -&gt; {operation.targetPath}
                              </small>
                            ) : null}
                            {operation.reason ? <small>{operation.reason}</small> : null}
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p>Prepare or select a run to inspect staging changes.</p>
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="empty-state">
              <h2>No task selected</h2>
              <p>Create a project and task to start staging workspaces and previewing changes.</p>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

export default App;
