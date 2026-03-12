import { contextBridge, ipcRenderer } from "electron";
import type { CreateProjectInput, CreateTaskInput, DesktopApi } from "@copal/shared";

const api: DesktopApi = {
  bootstrap: () => ipcRenderer.invoke("bootstrap"),
  getVmStatus: () => ipcRenderer.invoke("vm:get-status"),
  listProjects: () => ipcRenderer.invoke("projects:list"),
  createProject: (input: CreateProjectInput) => ipcRenderer.invoke("projects:create", input),
  listTasks: () => ipcRenderer.invoke("tasks:list"),
  createTask: (input: CreateTaskInput) => ipcRenderer.invoke("tasks:create", input),
  prepareTaskRun: (taskId: string) => ipcRenderer.invoke("task-runs:prepare", taskId),
  previewTaskDiff: (taskRunId: string) =>
    ipcRenderer.invoke("task-runs:preview-diff", taskRunId),
  listTaskRuns: (taskId: string) => ipcRenderer.invoke("task-runs:list", taskId),
  listArtifacts: (taskRunId: string) => ipcRenderer.invoke("artifacts:list", taskRunId),
  pickFolder: () => ipcRenderer.invoke("dialog:pick-folder")
};

contextBridge.exposeInMainWorld("copalApi", api);

