# Antigravity Sidebar (`agy-sidebar`)

An Obsidian desktop plugin that runs **Antigravity CLI (`agy`)** natively in a real interactive terminal inside your Obsidian sidebar.

Derived from [obsidian-claude-sidebar](https://github.com/derek-larson14/obsidian-claude-sidebar) (MIT License), tailored specifically for Antigravity CLI (`agy`).

## Features

- **Real Interactive Terminal (`xterm.js` + PTY/ConPTY)**: Full TUI support, ANSI colors, Obsidian light/dark theme sync, IME input, clickable vault paths & URLs, drag-and-drop notes/files, and clipboard image paste.
- **Full `agy` CLI Configuration**:
  - Execution mode (`--mode accept-edits | auto | plan`)
  - Reasoning effort (`--effort low | medium | high | xhigh | max`)
  - Custom model (`--model`) with live detection via `agy models`
  - Terminal sandbox (`--sandbox`) and YOLO mode (`--dangerously-skip-permissions`)
  - Repeatable additional workspace directories (`--add-dir`)
  - Extra CLI flags and custom environment variables
- **Conversation & Project Workflow**:
  - Resume last conversation (`--continue`, fixed for Windows too)
  - Interactive conversation picker (`agy conversations list` + `--conversation <id>`)
  - Quick-launch mode selector (Plan / Accept Edits / Auto / YOLO / Sandbox)
  - Project folder picker with recent history
  - Send active file path or editor selection (with `[[wikilink]]` resolution) directly to AGY
- **Coexists with `claude-sidebar`**: Completely isolated view type, CSS classes, commands, and temp files.

## Prerequisites

- **Antigravity CLI (`agy`)** installed and authenticated.
- **Windows**: Python 3 with `pywinpty` installed (`pip install pywinpty`).
- **macOS / Linux**: Python 3 (built-in `pty` module, no extra packages needed).

## Build & Local Development

Run `npm install` and `npm run build` to bundle `main.js` via `esbuild` (`npm run dev` for watch mode), or run `./build-local.ps1` in PowerShell to build and sync `main.js`, `manifest.json`, and `styles.css` into `.obsidian/plugins/agy-sidebar/`.
