<p align="center">
  <img src="assets/logo.png" alt="codex-mcp" width="500">
</p>

<h3 align="center">Let your AI agents talk to Codex.</h3>

<p align="center">
  <a href="#setup">Setup</a> •
  <a href="#tools">Tools</a> •
  <a href="#modes">Modes</a> •
  <a href="#models--reasoning">Models</a> •
  <a href="#tests">Tests</a> •
  <a href="#architecture">Architecture</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-1.0.0-blue.svg" alt="Version">
  <img src="https://img.shields.io/badge/node-%3E%3D18-00ADD8.svg" alt="Node Version">
  <img src="https://img.shields.io/badge/license-ISC-green.svg" alt="License">
</p>

---

MCP server that wraps the [Codex CLI](https://github.com/openai/codex) for Claude Code, Gemini CLI, or any MCP client. Session management, sandbox modes, configurable reasoning effort, and structured JSONL output parsing.

- **Cross-model conversations** — Ask Claude or Gemini to consult Codex (GPT-5.5) for a second opinion, code review, or implementation
- **Sandbox modes** — `readonly` for safe research, `yolo` for full write access within the working directory
- **Session persistence** — Resume multi-turn conversations with the same session ID
- **Full observability** — Actions (file changes, commands run) are captured alongside the text response

## Setup

### Prerequisites

- [Codex CLI](https://github.com/openai/codex) installed and authenticated (`npm install -g @openai/codex`)
- Node.js 18+

### Install

```bash
git clone https://github.com/bobbyrathoree/codex-mcp.git && cd codex-mcp
npm install
npm run build
```

### Add to Claude Code

```bash
claude mcp add --scope user codex node /path/to/codex-mcp/dist/index.js
```

Or add to `~/.claude.json` under `mcpServers`:

```json
{
  "codex": {
    "type": "stdio",
    "command": "node",
    "args": ["/path/to/codex-mcp/dist/index.js"],
    "env": {}
  }
}
```

### Add to Gemini CLI

Add to `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": ["/path/to/codex-mcp/dist/index.js"]
    }
  }
}
```

## Tools

### `codex_chat`

Send a message to Codex and get a response with full action tracking.

```
message           — The prompt to send
session_id        — Resume a previous conversation (optional)
model             — Model override (optional, defaults to config)
reasoning_effort  — low | medium | high | xhigh (optional, defaults to config)
timeout_seconds   — Max wait time in seconds (optional, default: 900)
mode              — readonly | yolo (default: readonly)
working_dir       — Working directory for project context (optional)
```

**Example response:**

```json
{
  "session_id": "019d5a34-4da0-7ff2-ae4a-0019a6b1fd30",
  "model_used": "gpt-5.5",
  "response": "The project name is codex-mcp, version 1.0.0.",
  "actions": [
    {
      "type": "command_execution",
      "command": "cat package.json",
      "exit_code": 0,
      "output": "{\"name\": \"codex-mcp\", ...}"
    }
  ],
  "usage": {
    "input_tokens": 16975,
    "cached_input_tokens": 3456,
    "output_tokens": 95
  }
}
```

### `codex_list_sessions`

List all Codex sessions from the session index.

### `codex_get_session`

Get details about a specific session — working directory, model, CLI version.

### `codex_delete_session`

Delete a session by ID (removes from index and deletes session file).

## Modes

| Mode | Codex CLI Flags | What Codex can do | Use when |
|------|----------------|-------------------|----------|
| `readonly` | `-s read-only` | Read files, run read-only commands — cannot modify anything | Research, code review, information gathering |
| `yolo` | `--full-auto` | Read/write files, run commands within working_dir without confirmation | Writing code, running builds, file generation |

In `readonly` mode, write attempts are blocked by the sandbox:
```
touch test.txt: Operation not permitted
```

## Models & Reasoning

### Available Models

| Model | Description |
|-------|-------------|
| `gpt-5.5` | Flagship frontier model (recommended) |
| `gpt-5.4` | Previous flagship |
| `gpt-5.4-mini` | Fast, efficient for responsive tasks |
| `gpt-5.3-codex` | Best for complex software engineering |
| `gpt-5.2-codex` | Previous generation coding model |
| `gpt-5.1-codex` | Older generation |
| `gpt-5-codex` | Original Codex model |

Omit `model` to use whatever is configured in `~/.codex/config.toml`.

### Reasoning Effort

Controls how much thinking the model does before responding.

| Level | Use when |
|-------|----------|
| `low` | Simple questions, quick lookups |
| `medium` | Standard tasks, moderate complexity |
| `high` | Complex code review, multi-file analysis |
| `xhigh` | Deep codebase exploration, architectural decisions |

Omit `reasoning_effort` to use the configured default.

### Timeout

Default: **900 seconds (15 minutes)**. Override with `timeout_seconds` for:
- Long-running tasks: `timeout_seconds: 1800` (30 min)
- Quick questions: `timeout_seconds: 60` (1 min)

## Tests

```bash
npm test
```

36 tests covering JSONL output parsing, argument builders (exec + resume), reasoning effort passthrough, config resolution, and session management.

## Architecture

```
Claude Code / Gemini CLI / MCP Client
        │
        ▼
   codex-mcp (stdio MCP server)
        │
        ▼
   codex exec --json (spawned per request)
        │
        ▼
   OpenAI API
```

- **No API keys in the server** — authentication is handled by the Codex CLI
- **Safe execution** — uses `spawn()` with array args (no shell injection)
- **JSONL parsing** — clean line-by-line event stream, no regex hacks
- **Action tracking** — file changes and command executions captured in structured format
- **Configurable timeout** — per-request or global, prevents hung processes

### How sessions work

```
First call (no session_id):
  codex exec --json -s read-only -C /project "your prompt"
  → returns thread_id as session_id

Follow-up (with session_id):
  codex exec resume --json <session_id> "your follow-up"
  → resumes with full conversation context
```

Sessions are stored by the Codex CLI in `~/.codex/sessions/` and indexed in `~/.codex/session_index.jsonl`.

## License

ISC
