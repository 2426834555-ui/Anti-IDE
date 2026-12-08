---
name: wb
description: Quick shortcut (/wb) to open the Anti-IDE side pane for the current conversation's active workspace folder.
---

# /wb — Open Anti-IDE

Immediately call the `open_fde_workbench` MCP tool on `fde-workbench_fde_workbench`:
- If this conversation has an active workspace folder, pass `project` set to that workspace's absolute path.
- If the user passed a file path or tab name after `/wb` (e.g. `/wb terminal` or `/wb src/App.vue`), pass `tab` or `file` accordingly.
- Keep your reply to one short confirmation line after opening the pane.
