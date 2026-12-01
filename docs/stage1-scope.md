# Stage 1 scope and source mapping

This implementation follows the user-supplied Brisk 0.4.3 `README.md` and `docs/features.md` for the first milestone only.

| Brisk feature area | Brisk features reference | Electron Stage 1 implementation |
|---|---|---|
| Workspace layout | `docs/features.md`, Interface layout (opening section) | `src/renderer/index.html`, `styles.css` |
| Project open/recent | Projects and project menu | Main-process folder dialog and persisted recent folder list |
| Project tree | Project view / navigation | `project-tree.js` with lazy per-folder reads and virtual rows |
| Editor surface | Editor display and editing | CodeMirror 6 controller in `editor.js` |
| Syntax colors | Supported file types | Python, JS/TS, HTML, CSS, JSON, Markdown parsers |
| Tabs and file lifecycle | Tabs / Files | `app.js` in-memory tabs, dirty state, save/save-as/close prompts |
| Search | Search Everywhere / Find in Files | Debounced dialog UI and worker-backed filesystem search |
| Keymap | Shortcuts and navigation | Stage 1 shortcuts wired in editor and app modules |
| Appearance | Theme and status information | Persisted dark/light theme and statusbar |

Stage 1 deliberately excludes all Stage 2–5 subsystems until the user confirms that Stage 1 works.
