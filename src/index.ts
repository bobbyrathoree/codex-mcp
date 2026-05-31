#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

export const CODEX_BINARY = process.env.CODEX_BINARY || 'codex';
const DEFAULT_TIMEOUT_MS = 900_000; // 15 minutes

// Types
interface CodexResponse {
  session_id: string;
  model_used: string;
  response: string;
  actions: Action[];
  usage: Usage | null;
}

interface Action {
  type: string;
  [key: string]: unknown;
}

interface Usage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
}

interface SessionIndexEntry {
  id: string;
  thread_name: string;
  updated_at: string;
}

// Codex home directory
export function getCodexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

// Build args for `codex exec`
export function buildExecArgs(options: {
  message: string;
  model?: string;
  reasoningEffort?: string;
  mode: 'readonly' | 'yolo';
  workingDir?: string;
}): string[] {
  const args = ['exec', '--json', '--skip-git-repo-check'];

  if (options.model) {
    args.push('-m', options.model);
  }

  if (options.reasoningEffort) {
    args.push('-c', `model_reasoning_effort="${options.reasoningEffort}"`);
  }

  if (options.mode === 'readonly') {
    args.push('-s', 'read-only');
  } else if (options.mode === 'yolo') {
    args.push('--full-auto');
  }

  if (options.workingDir) {
    args.push('-C', options.workingDir);
  }

  args.push(options.message);
  return args;
}

// Build args for `codex exec resume`
export function buildResumeArgs(options: {
  sessionId: string;
  message: string;
  model?: string;
  reasoningEffort?: string;
  mode: 'readonly' | 'yolo';
}): string[] {
  const args = ['exec', 'resume', '--json', '--skip-git-repo-check'];

  if (options.model) {
    args.push('-m', options.model);
  }

  if (options.reasoningEffort) {
    args.push('-c', `model_reasoning_effort="${options.reasoningEffort}"`);
  }

  // resume does NOT accept -s, but DOES accept --full-auto
  if (options.mode === 'yolo') {
    args.push('--full-auto');
  }

  args.push(options.sessionId, options.message);
  return args;
}

// Parse JSONL output from codex exec --json
export function parseCodexJsonl(stdout: string): {
  threadId: string;
  messages: string[];
  actions: Action[];
  usage: Usage | null;
} {
  const lines = stdout.split('\n').filter(line => line.trim());
  let threadId = '';
  const messages: string[] = [];
  const actions: Action[] = [];
  let usage: Usage | null = null;

  for (const line of lines) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // skip non-JSON lines
    }

    switch (event.type) {
      case 'thread.started':
        threadId = event.thread_id as string;
        break;
      case 'item.completed': {
        const item = event.item as Record<string, unknown> | undefined;
        if (!item) break;
        if (item.type === 'agent_message') {
          messages.push(item.text as string);
        } else if (item.type === 'file_change') {
          actions.push({
            type: 'file_change',
            changes: item.changes,
            status: item.status,
          });
        } else if (item.type === 'command_execution') {
          actions.push({
            type: 'command_execution',
            command: item.command,
            exit_code: item.exit_code,
            output: item.aggregated_output,
          });
        }
        break;
      }
      case 'turn.completed': {
        const u = event.usage as Record<string, number> | undefined;
        if (u) {
          usage = {
            input_tokens: u.input_tokens || 0,
            cached_input_tokens: u.cached_input_tokens || 0,
            output_tokens: u.output_tokens || 0,
          };
        }
        break;
      }
    }
  }

  if (!threadId) {
    throw new Error(`No thread.started event in Codex output: ${stdout.substring(0, 500)}`);
  }

  return { threadId, messages, actions, usage };
}

// Low-level: spawn codex CLI and collect output
function spawnCodex(
  args: string[],
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(CODEX_BINARY, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Pipe empty string to stdin and close it to avoid "Reading additional input from stdin..."
    proc.stdin.end();

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => { stdout += data.toString(); });
    proc.stderr.on('data', (data) => { stderr += data.toString(); });
    proc.on('error', (err) => reject(new Error(`Failed to start codex: ${err.message}`)));

    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
      reject(new Error(`Codex timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
  });
}

// High-level: run codex and parse the response
async function runCodex(options: {
  message: string;
  sessionId?: string;
  model?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
  mode: 'readonly' | 'yolo';
  workingDir?: string;
}): Promise<CodexResponse> {
  const args = options.sessionId
    ? buildResumeArgs({
        sessionId: options.sessionId,
        message: options.message,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        mode: options.mode,
      })
    : buildExecArgs({
        message: options.message,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        mode: options.mode,
        workingDir: options.workingDir,
      });

  const { stdout, stderr, code } = await spawnCodex(args, options.timeoutMs);

  if (code !== 0 && !stdout) {
    throw new Error(stderr || `Codex exited with code ${code}`);
  }

  const parsed = parseCodexJsonl(stdout);

  return {
    session_id: parsed.threadId,
    model_used: options.model || 'config-default',
    response: parsed.messages.join('\n\n'),
    actions: parsed.actions,
    usage: parsed.usage,
  };
}

// Read session index from disk
export async function readSessionIndex(): Promise<SessionIndexEntry[]> {
  const indexPath = path.join(getCodexHome(), 'session_index.jsonl');
  let content: string;
  try {
    content = await fs.readFile(indexPath, 'utf-8');
  } catch {
    return [];
  }

  const entries: SessionIndexEntry[] = [];
  for (const line of content.split('\n').filter(l => l.trim())) {
    try {
      entries.push(JSON.parse(line) as SessionIndexEntry);
    } catch {
      continue;
    }
  }
  return entries;
}

// Find a session file by UUID under ~/.codex/sessions/
async function findSessionFile(sessionId: string): Promise<string | null> {
  const sessionsDir = path.join(getCodexHome(), 'sessions');

  async function searchDir(dir: string): Promise<string | null> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = await searchDir(fullPath);
        if (found) return found;
      } else if (entry.name.endsWith(`-${sessionId}.jsonl`)) {
        return fullPath;
      }
    }
    return null;
  }

  return searchDir(sessionsDir);
}

// Get session detail by reading the session file
async function getSessionDetail(sessionId: string): Promise<Record<string, unknown> | null> {
  const index = await readSessionIndex();
  const entry = index.find(e => e.id === sessionId);
  if (!entry) return null;

  const filePath = await findSessionFile(sessionId);
  if (!filePath) return { ...entry };

  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const firstLine = content.split('\n')[0];
    const meta = JSON.parse(firstLine);
    if (meta.type === 'session_meta' && meta.payload) {
      return {
        ...entry,
        cwd: meta.payload.cwd,
        model: meta.payload.model,
        cli_version: meta.payload.cli_version,
        source: meta.payload.source,
      };
    }
  } catch {
    // Fall through to basic entry
  }

  return { ...entry };
}

// Delete a session by removing from index and deleting the session file
async function deleteSession(sessionId: string): Promise<string> {
  const indexPath = path.join(getCodexHome(), 'session_index.jsonl');

  // Remove from index
  let content: string;
  try {
    content = await fs.readFile(indexPath, 'utf-8');
  } catch {
    throw new Error(`Session index not found`);
  }

  const lines = content.split('\n').filter(l => l.trim());
  const filtered = lines.filter(line => {
    try {
      const entry = JSON.parse(line);
      return entry.id !== sessionId;
    } catch {
      return true;
    }
  });

  if (filtered.length === lines.length) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  // Write filtered index atomically
  const tmpPath = indexPath + '.tmp';
  await fs.writeFile(tmpPath, filtered.join('\n') + '\n', 'utf-8');
  await fs.rename(tmpPath, indexPath);

  // Delete session file
  const filePath = await findSessionFile(sessionId);
  if (filePath) {
    await fs.unlink(filePath);
  }

  return 'Session deleted';
}

// Create MCP Server
const server = new McpServer({
  name: 'codex-mcp',
  version: '1.0.0',
});

// Tool: codex_chat
server.tool(
  'codex_chat',
  `Send a message to Codex (OpenAI). Returns response, session_id, and any actions taken.

IMPORTANT SESSION RULES:
1. First call: OMIT session_id to start a NEW conversation. Save the returned session_id.
2. Follow-up calls: Use ONLY the session_id YOU received from YOUR first call.
3. NEVER use session_ids from codex_list_sessions - those may belong to other agents.
4. If the conversation isn't going well, start fresh by omitting session_id.
5. Each agent should maintain its own isolated session.

MODE GUIDE:
- "readonly" (default): Codex can read files and run read-only commands, but cannot modify anything. Use for research, code review, and information gathering.
- "yolo": Codex can read/write files and run commands within working_dir without confirmation. Use ONLY when you need Codex to take action like writing code or running builds.

MODEL GUIDE:
- Omit model to use the user's configured default.
- Available models: "gpt-5.5" (flagship), "gpt-5.4", "gpt-5.4-mini" (fast), "gpt-5.3-codex" (best for complex code), "gpt-5.3-codex-spark", "gpt-5.2-codex", "gpt-5.2", "gpt-5.1-codex", "gpt-5.1", "gpt-5-codex", "gpt-5".

REASONING EFFORT:
- Controls how much thinking the model does. Higher = slower but more thorough.
- Values: "low", "medium", "high", "xhigh" (extra-high).
- Omit to use the user's configured default.
- Use "high" or "xhigh" for complex code tasks, "low" or "medium" for simple questions.

TIMEOUT:
- Maximum time in seconds to wait for Codex to respond. Default: 900 (15 minutes).
- Increase for large codebase exploration or complex multi-step tasks.
- Decrease for simple questions where you want a fast fail.`,
  {
    message: z.string().describe('The message to send to Codex'),
    session_id: z.string().optional().describe('YOUR session_id from a previous call. OMIT to start new conversation. NEVER use IDs from list_sessions.'),
    model: z.string().optional().describe('Model override. Options: "gpt-5.5" (flagship), "gpt-5.4", "gpt-5.4-mini" (fast), "gpt-5.3-codex" (best for complex code), "gpt-5.2-codex", "gpt-5.1-codex", "gpt-5-codex". Omit for user default.'),
    reasoning_effort: z.enum(['low', 'medium', 'high', 'xhigh']).optional().describe('How much thinking the model should do. "low"/"medium" for simple tasks, "high"/"xhigh" for complex code. Omit for user default.'),
    timeout_seconds: z.number().optional().describe('Max time in seconds to wait for Codex. Default: 900 (15 min). Increase for large tasks, decrease for simple questions.'),
    mode: z.enum(['readonly', 'yolo']).default('readonly').describe('Tool mode. "readonly" (default): can read files/run commands but not modify. "yolo": full read/write access within working_dir, no confirmation. Use readonly for research, yolo for actions.'),
    working_dir: z.string().optional().describe('Working directory for project context. Only applies to new sessions, ignored on resume.'),
  },
  async ({ message, session_id, model, reasoning_effort, timeout_seconds, mode, working_dir }) => {
    try {
      const result = await runCodex({
        message,
        sessionId: session_id,
        model,
        reasoningEffort: reasoning_effort,
        timeoutMs: timeout_seconds ? timeout_seconds * 1000 : undefined,
        mode: mode || 'readonly',
        workingDir: working_dir,
      });

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            session_id: result.session_id,
            model_used: result.model_used,
            response: result.response,
            actions: result.actions.length > 0 ? result.actions : undefined,
            usage: result.usage,
          }, null, 2),
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${(error as Error).message}`,
        }],
        isError: true,
      };
    }
  },
);

// Tool: codex_list_sessions
server.tool(
  'codex_list_sessions',
  `List available Codex sessions from the session index.

WARNING: These sessions may belong to OTHER agents. Do NOT use these session_ids
to resume conversations - only use the session_id returned from YOUR OWN codex_chat calls.
This tool is for inspection/debugging only.`,
  {
    working_dir: z.string().optional().describe('Not used for filtering, included for API symmetry'),
  },
  async () => {
    try {
      const sessions = await readSessionIndex();
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(sessions, null, 2),
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${(error as Error).message}`,
        }],
        isError: true,
      };
    }
  },
);

// Tool: codex_get_session
server.tool(
  'codex_get_session',
  `Get details about a specific Codex session. For inspection only.
Do NOT use retrieved session_ids to resume - only use YOUR OWN session_id from codex_chat.`,
  {
    session_id: z.string().describe('Session ID (UUID)'),
    working_dir: z.string().optional().describe('Not used, included for API symmetry'),
  },
  async ({ session_id }) => {
    try {
      const detail = await getSessionDetail(session_id);
      if (!detail) {
        return {
          content: [{
            type: 'text' as const,
            text: `Session not found: ${session_id}`,
          }],
          isError: true,
        };
      }
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(detail, null, 2),
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${(error as Error).message}`,
        }],
        isError: true,
      };
    }
  },
);

// Tool: codex_delete_session
server.tool(
  'codex_delete_session',
  'Delete a Codex session by ID. Removes from session index and deletes the session file.',
  {
    session_id: z.string().describe('Session ID (UUID) to delete'),
  },
  async ({ session_id }) => {
    try {
      const result = await deleteSession(session_id);
      return {
        content: [{
          type: 'text' as const,
          text: result,
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${(error as Error).message}`,
        }],
        isError: true,
      };
    }
  },
);

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Codex MCP server started');
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
