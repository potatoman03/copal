import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";

const workspaceRoot = resolve(__dirname, "../..");
const alias = {
  "@copal/shared": resolve(workspaceRoot, "packages/shared/src/index.ts"),
  "@copal/db": resolve(workspaceRoot, "packages/db/src/index.ts"),
  "@copal/runtime-supervisor": resolve(
    workspaceRoot,
    "packages/runtime-supervisor/src/index.ts"
  )
};

export default defineConfig({
  main: {
    resolve: { alias },
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    resolve: { alias },
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    resolve: {
      alias: {
        ...alias,
        "@renderer": resolve(__dirname, "src/renderer/src")
      }
    },
    plugins: [react()]
  }
});

