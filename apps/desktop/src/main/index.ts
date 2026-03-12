import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { CoPalRuntime } from "@copal/runtime-supervisor";
import type { CreateProjectInput, CreateTaskInput, DesktopApi } from "@copal/shared";

const workspaceRoot = resolve(__dirname, "../../../..");
const preferredHelperCandidate = resolve(
  workspaceRoot,
  "native/vm-helper/.build/debug/CoPalVMHelper"
);
const legacyHelperCandidate = resolve(
  workspaceRoot,
  "native/vm-helper/.build/debug/CoworkVMHelper"
);
const helperCandidate = process.env.COPAL_VM_HELPER
  ? process.env.COPAL_VM_HELPER
  : process.env.COWORK_VM_HELPER
    ? process.env.COWORK_VM_HELPER
    : existsSync(preferredHelperCandidate)
      ? preferredHelperCandidate
      : legacyHelperCandidate;

const runtime = new CoPalRuntime({
  dataDir: join(app.getPath("userData"), "copal-data"),
  vmHelperBinaryPath: helperCandidate
});

async function createWindow() {
  const win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1200,
    minHeight: 720,
    backgroundColor: "#f2eee5",
    webPreferences: {
      preload: join(__dirname, "../preload/index.mjs")
    }
  });

  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  if (rendererUrl) {
    await win.loadURL(rendererUrl);
  } else {
    await win.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

const api: DesktopApi = {
  bootstrap: () => runtime.bootstrap(),
  getVmStatus: () => runtime.getVmStatus(),
  listProjects: async () => runtime.listProjects(),
  createProject: async (input: CreateProjectInput) => runtime.createProject(input),
  listTasks: async () => runtime.listTasks(),
  createTask: async (input: CreateTaskInput) => runtime.createTask(input),
  prepareTaskRun: async (taskId: string) => runtime.prepareTaskRun(taskId),
  previewTaskDiff: async (taskRunId: string) => runtime.previewTaskDiff(taskRunId),
  listTaskRuns: async (taskId: string) => runtime.listTaskRuns(taskId),
  listArtifacts: async (taskRunId: string) => runtime.listArtifacts(taskRunId),
  pickFolder: async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"]
    });
    if (result.canceled) {
      return null;
    }
    return result.filePaths[0] ?? null;
  }
};

function registerIpcHandlers() {
  ipcMain.handle("bootstrap", () => api.bootstrap());
  ipcMain.handle("vm:get-status", () => api.getVmStatus());
  ipcMain.handle("projects:list", () => api.listProjects());
  ipcMain.handle("projects:create", (_, input: CreateProjectInput) => api.createProject(input));
  ipcMain.handle("tasks:list", () => api.listTasks());
  ipcMain.handle("tasks:create", (_, input: CreateTaskInput) => api.createTask(input));
  ipcMain.handle("task-runs:prepare", (_, taskId: string) => api.prepareTaskRun(taskId));
  ipcMain.handle("task-runs:list", (_, taskId: string) => api.listTaskRuns(taskId));
  ipcMain.handle("task-runs:preview-diff", (_, taskRunId: string) =>
    api.previewTaskDiff(taskRunId)
  );
  ipcMain.handle("artifacts:list", (_, taskRunId: string) => api.listArtifacts(taskRunId));
  ipcMain.handle("dialog:pick-folder", () => api.pickFolder());
}

app.whenReady().then(async () => {
  await runtime.bootstrap();
  registerIpcHandlers();
  await createWindow();

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
