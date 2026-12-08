---
name: fde-workbench
description: Open the FDE Workbench IDE side pane (file tree, code preview/editor, Git badge, embedded terminal, and devproc live server monitor with WeChat DevTools integration) and report live editing/done status to the FDE status capsule.
---

# FDE Workbench

Use this skill when the user asks to open the FDE Workbench / IDE panel, inspect workspace files alongside chat, check running dev servers (uni-app / Vite / Python / Node / Java), or update the FDE status capsule.

## Tools

- `open_fde_workbench`: Opens (or refreshes) the FDE Workbench UI in the side pane (`aux_pane`, side-by-side with the conversation). Always pass `project` set to the active workspace folder path when the conversation has an active workspace, plus optional `file` or `tab` (`"files" | "terminal" | "settings"`).
- `fde_report_status`: Updates the FDE status capsule at the top of the workbench (`state`: `"editing" | "done" | "idle"`, optional `note` and `files`). Call with `"editing"` when starting multi-file code changes and `"done"` with a brief summary when finished.
