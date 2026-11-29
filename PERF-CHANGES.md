# Low-end CPU changes (dual-core / 2-thread)

Not compiled or profiled by the author of these edits (no Rust toolchain was available); build and test locally.

- Helper processes (ty, ruff, git) now start at BELOW_NORMAL priority (`brisk_platform::process::background`).
- UI thread is raised to ABOVE_NORMAL priority at startup (`boost_ui_thread`).
- ty gets `RAYON_NUM_THREADS=1` when the machine has 2 or fewer hardware threads.
- On 2-or-fewer-thread CPUs the defaults for animations, smooth scrolling and caret blinking are off
  (a saved `settings.json` still overrides them).
- Debounces raised: ruff lint 300 -> 600 ms, gutter diff 150 -> 400 ms, occurrence highlight 300 -> 450 ms.
