# Stage 2 — Python intelligence

This document describes the Stage 2 implementation and its boundaries. It is not a promise that Stage 3+ features are already available.

## Tool discovery and lifecycle

Python tools are not started at application launch. Brisk checks for them when a Python file is opened or a Python-specific action is requested. Discovery order is:

1. `ruff` / `ty` in the project's `.venv`, `venv`, or `env` Scripts/bin folder.
2. The folder containing the detected project interpreter.
3. Executables found on `PATH`.
4. The app's `vendor/tools` folder or packaged `tools` resource folder.

The project interpreter resolver prefers `.venv`, then `venv`, then `env`, then Python on `PATH`. Child processes use the project root as their working directory, inherit the environment with UTF-8 settings, have bounded output/time limits, and use Node's native below-normal process priority setting (best-effort where the OS permits it). No tool is installed automatically.

For a one-time online install on Windows, run the helper from the Brisk Electron application folder and pass the project folder currently opened in the IDE:

```powershell
.\scripts\install-python-tools.ps1 -ProjectRoot 'C:\path\to\your\project'
```

The helper installs `ruff` and `ty` into that project's `.venv`, `venv`, or `env` when present; otherwise it uses Python on `PATH` (or the `py -3` launcher). You can also run `python -m pip install ruff ty` manually. After installation, choose **Tools → Refresh Project** and reopen a `.py` file. The application itself then runs offline as long as the installed executables remain available.

## Ruff inspections

- Unsaved Python text is passed on stdin with `ruff check --output-format=json --stdin-filename <path> -`.
- Checks are debounced by 360 ms and previous per-file requests are aborted when a newer edit supersedes them.
- Ruff's JSON results become CodeMirror diagnostics, gutter marks, the right-side error stripe, the inspection counter, and Problems rows.
- Project inspection runs `ruff check --output-format=json <project-root>` only after the user requests **Tools → Inspect Project with Ruff** or **Refresh** in Problems → Project.
- `Alt+Enter` requests Ruff and ty quick actions. Ruff fixes are applied to a temporary file inside the project so Ruff can still discover the project's configuration. Unsafe fixes are visibly marked and require confirmation.
- `Ctrl+Alt+L` runs `ruff format`. When the current selection is non-empty, the selection's 1-based line/column range is passed using Ruff's `--range` option; otherwise the whole file is formatted.
- `Ctrl+Alt+O` runs the import cleanup selection `F401,I001`. `Code Cleanup` runs Ruff safe fixes.
- Reformat on Save and Optimize Imports on Save are disabled by default. When enabled, imports run before formatting; the save is skipped if a transform fails in a way that prevents updating the buffer.

Ruff actions use explicit commands rather than parsing terminal text. `check --fix-only` writes the transformed file, so the helper reads that temporary file back instead of assuming fixed code is printed to stdout.

## ty language server

- One `ty server` process is started lazily per open project when a Python file is opened and ty is available.
- Documents are synchronized with full-text LSP updates after a short debounce. The client negotiates UTF-32 LSP positions (as supported by ty) and converts code-point columns to CodeMirror's UTF-16 offsets at every editor boundary, including diagnostics, navigation, and code actions.
- The client supports diagnostics, workspace diagnostics, completion, hover, definition/declaration/type definition, references, signature help, code actions, inlay hints, and rename edits.
- `workspace/didChangeConfiguration` sets `ty.diagnosticMode` to `workspace` so the user-requested Project Problems view can include project diagnostics.
- LSP requests are bounded by timeouts and can be cancelled when the renderer no longer needs the result. ty's process is stopped when the project changes or the app exits.

## Stage 2 UI and shortcuts

| Action | Shortcut / location |
|---|---|
| Go to Definition | `Ctrl+B` |
| Go to Type Definition | `Ctrl+Shift+B` |
| Quick Documentation (Markdown) | `Ctrl+Q` |
| Type Information | `Ctrl+Shift+P` |
| Quick Definition popup | `Ctrl+Shift+I` |
| Parameter Info / signature help | `Ctrl+P` |
| Find Usages | `Alt+F7` |
| Rename Python symbol (ty required) | `Shift+F6` |
| Intentions / Quick Fixes | `Alt+Enter` |
| Next / Previous problem | `F2` / `Shift+F2` |
| Reformat Code | `Ctrl+Alt+L` |
| Optimize Imports | `Ctrl+Alt+O` |
| Problems | `Alt+6` or the Problems tool window |

The inspection widget shows the current file's issue counts. The right-side stripe marks problem and TODO/FIXME locations. Problems supports Current File and Project scopes, with results rendered in a virtualized list. Quick documentation and definition previews render a restricted Markdown subset using text nodes; external links are passed to the main process, which only permits HTTP(S) URLs.

## Fallback behavior without ty

Ruff diagnostics, formatting, optimize-imports and safe Ruff fixes remain available when Ruff is installed. When ty is absent or starting, the editor offers local keyword/builtin completion, simple member-name suggestions, same-file definition navigation, and a local signature fallback where it can identify a call. Find Usages is explicitly labeled current-file-only without ty. Project-wide semantic navigation, safe cross-file rename, type diagnostics and ty code actions require ty.

A small set of syntax-only intentions is available without ty: simple f-string conversion, inversion of supported `if` comparisons, splitting a simple `and` condition, merging a simple nested `if`, and creating a function stub for a reported unresolved call. These transformations intentionally decline unsupported shapes instead of guessing.

## Current boundaries

- This is the Stage 2 Python feature set; Stage 3 run/debug/terminal/test tools, Stage 4 Git/package/local-history tools, and Stage 5 extras are not included.
- ty functionality is limited to the LSP methods actually requested by this client. Features not listed above (for example, semantic-token theming, document-symbol browser and selection-range UI) are not claimed as implemented.
- Python tool discovery is automatic and project-first; a full interpreter manager UI is not part of this stage.
- Ruff project scan can take longer on very large workspaces; it is user-triggered, cancellable, and not run continuously.
- The automated Node suite does not replace running the Electron app with the actual target project's installed Ruff/ty versions. A Windows launch and Pentium G630 CPU measurement are still required on the target machine.
