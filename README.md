# CoPal Local

CoPal is a local, Cowork-style task app built on top of `codex app-server`.

The product goal is simple:

- choose a folder
- describe the task
- let Codex read, reason, retrieve context, write staged outputs, and surface artifacts in a clean chat workspace

This repository contains both the product shell and the reusable runtime/harness that powers it.

## What CoPal Is

CoPal is not an IDE and it is not a generic chat wrapper.

It is a local task workspace for folder-scoped work:

- chat with Codex about a real folder
- ingest and retrieve local document context
- preview files and generated artifacts
- keep task state, runs, messages, and indexing metadata locally
- expose the same runtime as a reusable harness for other apps

The intended long-term shape is Cowork-like UX with Codex as the execution engine.

## Current Status

What works today:

- local web app with a Cowork-style layout
- start from a simple flow: select folder, describe task
- local harness and runtime around `codex app-server`
- task threads and worker/helper orchestration records
- staged local workspaces for task execution
- local ingestion and lexical retrieval for workspace files
- chat streaming through the local API event stream
- inline preview for common file types
- artifact/workspace split view with resizable preview
- SQLite-backed local product state

What is still incomplete:

- true VM-backed execution isolation
- guest-side execution of `codex app-server`
- full host apply-back / review pipeline
- mature browser automation runtime
- production-ready plugin and connector model
- polished background scheduling

The runtime is real. The VM story is still scaffolded.

## What CoPal Does

At a product level, CoPal lets a user:

- attach a local folder
- describe an outcome in plain language
- let Codex work against a staged workspace
- retrieve relevant local context from documents and code
- preview files such as `pdf`, `docx`, `xlsx`, `html`, `jsx`, images, and text
- keep the conversation, task state, and workspace context local

Internally, the app keeps the UI intentionally simple while the runtime handles the heavier pieces:

- task creation
- thread lifecycle
- ingestion/indexing
- context retrieval
- worker tracking
- artifact discovery
- Codex event translation

## Architecture

```mermaid
flowchart LR
  UI["Web UI (apps/web)"] --> API["Local API Server"]
  API --> HARNESS["CoPal Harness"]
  HARNESS --> RUNTIME["CoPal Runtime"]
  RUNTIME --> CODEX["codex app-server"]
  RUNTIME --> DB["SQLite"]
  RUNTIME --> STAGING["Staged Workspace"]
  RUNTIME --> INDEX["Local Ingestion Index"]
  RUNTIME --> VM["VM Helper (scaffold)"]
```

### Layers

- `apps/web`
  The main product surface. React client plus local Node API.
- `packages/harness`
  Reusable server/harness wrapper. Other apps can import this instead of copying route logic.
- `packages/runtime-supervisor`
  The real orchestration layer. Owns staging, ingestion, Codex connection, events, threads, and worker lifecycle.
- `packages/db`
  SQLite persistence for product state.
- `packages/shared`
  Shared contracts for tasks, runs, artifacts, approvals, messages, and events.
- `packages/guest-daemon`
  Guest-side scaffold for the future VM execution path.
- `native/vm-helper`
  Swift helper for the eventual macOS VM lifecycle.

## How It Works

### 1. User starts a task

The main user flow is:

1. Select a folder
2. Describe the task
3. Start

If the folder is not already known to the app, CoPal creates the project/root record automatically.

### 2. Runtime prepares a staged workspace

The runtime copies or stages the relevant task scope into a local staging directory under the app data folder.

This staged workspace is where Codex operates.

CoPal also writes task metadata into a hidden workspace metadata directory:

- `.copal/workspace-map.json`
- `.copal/workspace-memory.md`
- `.copal/context-index.json`

Those files help Codex understand scope, preserve durable task memory, and reuse local retrieval context across turns.

### 3. CoPal talks to Codex App Server

The runtime launches `codex app-server` as a child process and communicates with it over local WebSocket JSON-RPC.

The runtime is responsible for:

- starting or resuming task threads
- mapping app tasks to Codex threads
- sending user turns
- receiving Codex notifications
- translating those notifications into product events

### 4. Ingestion and retrieval happen locally

For large local folders, CoPal does not blindly stuff files into prompt context.

It parses and indexes supported files locally, then injects retrieved context into Codex turns.

Current ingestion support includes:

- `pdf`
- `docx`
- `xlsx` / `xls`
- `pptx`
- `html`
- `json`
- `csv`
- markdown
- code
- plain text

Current retrieval is lexical/FTS-based, not semantic reranking.

### 5. UI renders the task workspace

The web app subscribes to the local event stream and renders:

- task list
- chat thread
- thinking state
- helper/agent activity
- workspace files
- file previews
- artifacts

The preview surface can open inline alongside chat and is resizable.

## Repository Layout

```text
apps/
  web/                Main local web app
  desktop/            Older Electron shell
packages/
  shared/             Shared contracts and types
  db/                 SQLite wrapper and migrations
  runtime-supervisor/ Main runtime/orchestration layer
  harness/            Reusable local harness/server package
  guest-daemon/       Guest-side scaffold
  plugin-sdk/         Plugin manifest typing and validation
native/
  vm-helper/          Swift VM helper scaffold
scripts/
  benchmark-ingestion.mjs
  cleanup-demo-data.mjs
  cleanup-dev-ports.mjs
  ensure-vm-helper.mjs
tests/
  diff-engine.test.ts
  plugin-manifest.test.ts
```

## Local Data

By default, CoPal stores local app data under:

- `.copal-data/web`
- `.copal-data/harness`
- `.copal-data/benchmarks`

For compatibility, some runtime entrypoints still fall back to old `.cowork-data/...` paths if they already exist.

Local SQLite state currently includes:

- projects
- tasks
- task runs
- task messages
- worker records
- approvals
- artifacts
- ingestion documents and chunks

## Quick Start

### Requirements

- macOS
- Node.js installed locally
- `pnpm` installed locally
- a working `codex` installation on your path, with `codex app-server` available
- Swift toolchain if you want to build the VM helper

Important:

- this repository is a source checkout, not a packaged app release
- CoPal does not bundle Codex for you yet
- if `codex` is not on your shell path, set `CODEX_BINARY_PATH` to the binary you want CoPal to launch
- your local Codex setup still needs to be authenticated the way you normally use it, such as ChatGPT/Codex sign-in or API-key-backed access

You can sanity-check the most important prerequisite with:

```bash
codex --version
```

If that fails, CoPal will not be able to start the local Codex runtime.

### Clone and install

```bash
git clone git@github.com:potatoman03/copal.git
cd copal
pnpm install
```

### Run the app

```bash
pnpm dev
```

This starts:

- web UI at `http://localhost:5173`
- local API at `http://localhost:8787`

### First use

After `pnpm dev`:

1. Open `http://localhost:5173`
2. Select a folder
3. Describe the task in plain language
4. Press `Start`
5. Chat with CoPal in the center pane
6. Use the right side to inspect workspace files, previews, and artifacts

That is the main product flow. You do not need to create projects manually for normal use.

### If Codex is installed somewhere custom

Run CoPal with an explicit binary path:

```bash
CODEX_BINARY_PATH=/absolute/path/to/codex pnpm dev
```

### Build

```bash
pnpm build
```

### Typecheck

```bash
pnpm typecheck
```

### Test

```bash
pnpm test
```

## Useful Commands

### Run the harness without the web app

```bash
pnpm dev:harness
```

### Run the older Electron shell

```bash
pnpm dev:desktop
```

### Remove demo/smoke data

```bash
pnpm cleanup:demo
```

### Build the native VM helper

```bash
cd native/vm-helper
swift build
```

### Run the ingestion benchmark

```bash
pnpm benchmark:ingestion
pnpm benchmark:ingestion -- --profile small
pnpm benchmark:ingestion -- --profile large
```

Latest benchmark report:

- `.copal-data/benchmarks/reports/latest.json`

## Using CoPal

The intended everyday flow is:

1. choose the folder you want CoPal to work with
2. describe the outcome you want
3. let Codex read the staged workspace and respond in chat
4. open generated or discovered files in the preview pane

CoPal is best suited right now for:

- document-heavy local folders
- summarization and synthesis
- file-based research tasks
- generating previewable local artifacts
- iterating in chat against a real workspace

What a user should expect today:

- Codex runs locally as a child process launched by CoPal
- local files are staged into a workspace before Codex works with them
- retrieved local context is injected into turns when useful
- previews are available for common document and web file types
- the UI is web-based and local-first

## Harness Reuse

The reusable entrypoint is `@copal/harness`.

That package exposes:

- `CoPalHarness`
- `CoPalHarnessServer`
- `createCoPalHarnessApp(...)`
- `createCoPalApiRouter(...)`

Example:

```ts
import { CoPalHarness, CoPalHarnessServer } from "@copal/harness";

const harness = new CoPalHarness({
  dataDir: "/absolute/path/to/data"
});

const server = new CoPalHarnessServer({ harness });
await server.listen(8787);
```

This is the main reason the project is split the way it is: the web UI is only one consumer of the CoPal runtime.

## Preview and Artifact Support

The local preview surface currently supports inline viewing for:

- `pdf`
- images
- `html`
- `docx`
- `xlsx`
- `jsx`
- text-like files

Unsupported file types still appear in the workspace and can be opened externally.

## Contribution Guide

### What to focus on

Good contribution areas:

- improving the web workspace UX
- tightening the Codex runtime/harness boundary
- extending ingestion quality and retrieval relevance
- making artifact preview/export more robust
- finishing the VM execution path
- reducing local state and staging edge cases

### Before opening a change

Run:

```bash
pnpm typecheck
pnpm test
pnpm build
```

If you changed the Swift helper:

```bash
cd native/vm-helper
swift build
```

### Contributing principles

- keep the web UI simple and task-first
- keep Codex as the execution engine, not a mocked layer
- keep runtime logic reusable through `@copal/harness`
- prefer local-first behavior and explicit boundaries
- be honest about what is scaffolded versus production-ready

### If you add a new capability

Prefer placing it in the lowest correct layer:

- UI-only behavior: `apps/web`
- shared task/runtime API: `packages/shared`
- persistence: `packages/db`
- orchestration: `packages/runtime-supervisor`
- reusable API surface: `packages/harness`
- future guest/VM execution work: `packages/guest-daemon` or `native/vm-helper`

## Known Limitations

- CoPal still runs Codex on the host-side runtime, not inside a real guest VM
- VM helper status is scaffolded, not full virtualization
- retrieval is lexical, not semantic
- preview and artifacts are stronger than export/apply-back
- the Electron shell is not the primary product surface anymore

## Roadmap Direction

The high-value next steps are:

- move execution fully into the guest VM
- turn staged outputs into a true reviewed apply-back flow
- improve retrieval quality with stronger ranking
- add real browser execution and connector/plugin plumbing
- keep the UI as simple as Cowork while deepening the runtime underneath

## License / Ownership

This repository is licensed under the MIT License.

See [LICENSE](/Volumes/Jon/Projects/codexwork/LICENSE).
