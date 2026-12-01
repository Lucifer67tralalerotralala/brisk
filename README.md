# Brisk IDE — Electron rewrite (Stage 2)

A lightweight Electron + plain HTML/CSS/JavaScript reimplementation of Brisk IDE 0.4.3. Stage 1's Brisk-matched desktop shell is preserved; Stage 2 adds Python linting, formatting, type intelligence, inspections, intentions and the Problems interface.

This is a staged rewrite, not a claim that all five stages are complete. Do not begin Stage 3 until Stage 2 has been tested and accepted.

## Stage 2 feature set

### Editor and inspections

- Ruff checks the current unsaved Python buffer after a 360 ms debounce. Older checks for the same file are aborted.
- Diagnostics appear as editor squiggles, gutter markers, an error stripe, the top-right inspection counter and the Problems panel.
- Unused imports/variables are dimmed; deprecated diagnostics are struck through; warnings and errors use distinct severity styles.
- `F2` / `Shift+F2` move between problems, prioritizing errors.
- **Problems** (`Alt+6`) has **Current File** and **Project** scopes. Project inspection is explicitly user-triggered and its results use a virtualized list.
- The right stripe also shows deferred TODO/FIXME comment markers and the current caret position.

### Ruff actions

| Action | Shortcut / location |
|---|---|
| Reformat Code | `Ctrl+Alt+L` |
| Optimize Imports | `Ctrl+Alt+O` |
| Code Cleanup (safe Ruff fixes) | Code menu |
| Quick fixes and intentions | `Alt+Enter` |
| Inspect whole project | Tools → Inspect Project with Ruff |

Reformat Code uses Ruff's `--range` when the selection is non-empty and formats the whole file otherwise. Optimize Imports selects `F401,I001`. Code Cleanup applies Ruff's safe automatic fixes. Unsafe fixes are identified in the intentions menu and require confirmation. Reformat on Save and Optimize Imports on Save are optional and off by default; imports run before formatting.

### ty language server

A single `ty server` child process is started lazily per project when a Python file is opened, if ty is installed. The client uses the project's environment and sends debounced document changes. It supports:

- Type diagnostics and workspace diagnostics.
- Completion and auto-import text edits.
- Hover / Quick Documentation (`Ctrl+Q`).
- Go to Definition (`Ctrl+B`), Go to Type Definition (`Ctrl+Shift+B`) and Quick Definition (`Ctrl+Shift+I`).
- Signature / Parameter Info (`Ctrl+P`).
- Find Usages (`Alt+F7`).
- Code actions / quick fixes (`Alt+Enter`).
- Inlay type and parameter hints, with optional display and double-click insertion of supported type annotations.
- Project-aware Python symbol rename (`Shift+F6`).

The LSP client sends `ty.diagnosticMode = "workspace"` using the documented `workspace/didChangeConfiguration` message. Requests are bounded and cancellable; the server is stopped when the project changes or the app exits.

### Fallback if ty is missing

Ruff features still work. The editor uses local keyword/builtin completion, simple member-name suggestions, current-file definition navigation, and a local signature fallback where it can identify a call. Find Usages is labeled current-file-only without ty. Cross-file semantic navigation, rename and ty quick fixes require ty.

Syntax-only intentions are intentionally conservative: supported simple f-string conversion, supported `if` inversion, splitting a simple `and` condition, merging a simple nested `if`, and creating a function stub for a reported unresolved call. Unsupported shapes are left unchanged rather than guessed.

## Structure

```text
src/
  main/
    main.js               Electron lifecycle, secure IPC and process ownership
    preload.js            Narrow, context-isolated renderer bridge
    project-worker.js     Worker-thread tree and search operations
    python-tools.js       Ruff discovery, low-priority child processes and transforms
    ty-lsp.js              Minimal JSON-RPC/LSP transport for one ty server per project
  renderer/
    index.html             Brisk-inspired application shell
    styles.css             Dark/light Brisk UI, editor and Python tool styling
    app.js                 Menus, tool windows, Problems and session state
    editor.js              CodeMirror editor, diagnostics, hints and keymap
    python-intelligence.js Ruff + ty orchestration, debounce and fallbacks
    python-intentions.js   Conservative syntax-only intentions
    markdown.js            Safe restricted Markdown renderer for docs popups
    project-tree.js        Lazy, virtualized project navigation
    languages/             Lazy-loaded CodeMirror grammars
    fonts/ and icons/      Bundled fonts, icons and their license notices
scripts/
  install-python-tools.ps1 One-time Ruff/ty installation helper
  clean.js                 Removes generated renderer bundle/release output
docs/
  stage1-scope.md           Stage 1 implementation notes
  stage2-python-tools.md    Stage 2 tool lifecycle, commands and known limits
```

## Dependency budget

- **Electron 33.2.1** — desktop Chromium/Node runtime, inherited from the PyLite base.
- **CodeMirror 6** (`codemirror`, language packages and core modules) — modular, viewport-rendered editor chosen over Monaco for the target PC.
- **`@codemirror/autocomplete`** — completion popup integration.
- **`@codemirror/lint`** — diagnostics, squiggles and gutter annotations.
- **esbuild 0.28.2** — build-time-only bundler for local ESM renderer modules.
- **Node `worker_threads` / `child_process`** — built-in APIs; no extra runtime packages for scans, Ruff or ty transport.
- **Ruff and ty** — external Python executables installed once into the project's `.venv`/`venv`/`env` or made available on `PATH`. They do not download anything while the IDE runs.

No React, Vue, Angular, Monaco, telemetry, hosted API, runtime network request or automatic language-server download is included. All JavaScript packages are pinned in `package.json`; `npm install` is required once. After that, the app can operate offline if the Python tools are present locally.

## Setup (Windows 10 x64)

Install Node.js 20 or newer once. In PowerShell, from this project folder:

```powershell
npm install
npm test
npm start
```

Install Ruff and ty once (requires internet for the package install). Run the helper from the Brisk Electron application folder and pass the folder opened in the IDE:

```powershell
.\scripts\install-python-tools.ps1 -ProjectRoot 'C:\path\to\your\project'
```

The helper installs into that project's `.venv\Scripts\python.exe`, then `venv` or `env`, and otherwise uses Python on `PATH` or `py -3`. You can also install manually with `python -m pip install ruff ty`. Afterwards choose **Tools → Refresh Project**, then reopen a `.py` file. No installation is started by the IDE.

For the software-rendering path:

```powershell
.\run-software.cmd
```

`PYLITE_SOFTWARE=1` is checked before Electron becomes ready and invokes Electron's `app.disableHardwareAcceleration()`.

## Portable build

```powershell
.\Build.cmd
```

The Windows build creates `release\BriskIDE\BriskIDE.exe`, a portable app folder and `release\BriskIDE-portable-win32-x64.zip`. Copy the folder/ZIP to another Windows x64 machine and launch it; no installer or admin rights are needed. Runtime Python tools must also be installed locally or bundled under `vendor\tools` before running offline.

## Build using GitHub Actions

A Windows x64 GitHub Actions workflow is included at `.github/workflows/windows-portable.yml`. Push this complete folder to a GitHub repository on the `main` branch; GitHub will install Node.js dependencies, run `npm test`, and build the portable Windows folder and ZIP. Download the `BriskIDE-Windows-x64` artifact from the completed run under the repository's **Actions** tab. You can also start a build manually with **Actions → Build Windows portable app → Run workflow**.

Step-by-step instructions are in [`docs/build-with-github-actions.md`](docs/build-with-github-actions.md).

## Tests and validation

```powershell
npm test
```

The Node suite covers project-worker behavior, Ruff parsing and process cancellation, Ruff range validation, ty LSP framing/configuration, Python intentions, Stage 2 UI wiring and JavaScript syntax. Tests do not launch the Electron window or run a real Ruff/ty server.

### Suggested Stage 2 checks

1. Install Ruff and ty using the script above. Open a project with a `.venv`, then open a Python file. The status strip should identify both tools and ty should report ready after startup.
2. Type an unused import or an undefined name, pause briefly, and check the squiggle, inspection counter, stripe and Problems → Current File. Press `Alt+Enter` on an issue and inspect available actions.
3. Make a small formatting change. Select only a few lines and press `Ctrl+Alt+L`; only that selected range should be formatted. Then run `Ctrl+Alt+O` and verify unused imports/import order are handled.
4. Use completion, hover (`Ctrl+Q`), definition (`Ctrl+B`), type definition (`Ctrl+Shift+B`), Parameter Info (`Ctrl+P`) and Find Usages (`Alt+F7`) on symbols in a multi-file Python project.
5. Choose Tools → Inspect Project with Ruff and Problems → Project. Enable one Actions on Save option, save a Python file, and verify the action runs; disable it again to verify the default can be restored.

## Current boundaries

- Stage 3 (run configurations, Run console, integrated terminal, debugpy, variables/evaluate and test runners), Stage 4 (Git, packages/venvs, Local History) and Stage 5 (database viewer, TODO tool window, bookmarks, scratch files and `.idea` import) are not included.
- The client implements the LSP features listed above; it does not claim every optional ty LSP feature (for example semantic-token coloring, a dedicated symbol browser or selection-range UI).
- Python environment selection is project-first and automatic; a full interpreter manager UI is not part of this stage.
- Ruff project inspection is user-triggered and cancellable, not a continuous project scan.
- The automated checks do not prove actual GPU/CPU usage or launch behavior on the Pentium G630. Please measure the real build on that target before treating the CPU budget as verified.

## Licenses

The Brisk 0.4.3 reference archive identifies the source as MIT/Apache-2.0 dual licensed; corresponding license texts are included. Bundled JetBrains Mono fonts retain their SIL Open Font License notice in `src/renderer/fonts/OFL.txt`. Lucide notice is retained in `src/renderer/icons/LICENSE-lucide.txt`.
