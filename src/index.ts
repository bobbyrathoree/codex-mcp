#!/usr/bin/env node
/**
 * codex-mcp: MCP server for OpenAI Codex CLI
 *
 * Wraps `codex exec` to expose it as a stateful tool for Claude Code, Gemini
 * CLI, or any MCP client. Sibling to kiro-mcp / gemini-mcp, but Codex is much
 * friendlier to automate than Kiro:
 *
 *   - `codex exec --json` emits a clean JSONL event stream. We parse
 *     `thread.started` (session id), `item.completed`/`agent_message`
 *     (response text), and `turn.completed` (token usage). No ANSI stripping,
 *     no SQLite fallback, no truncation heuristics needed.
 *   - `codex exec resume <UUID>` continues a session by its thread id; memory
 *     persists across calls. `--last` resumes the most recent.
 *   - Sessions are persisted at
 *     ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl whose first line
 *     is a `session_meta` record (id, cwd, timestamp) — used by the
 *     list/get session tools.
 *
 * Defaults match Bobby's Bedrock setup: GPT-5.5, xhigh reasoning effort.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import { realpathSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { fileURLToPath } from 'url';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// The codex binary. The internal OpenAICodex wrapper lives at ~/.local/bin/codex
// and exec's into the native binary; either works here. Override with CODEX_BINARY.
export const CODEX_BINARY = process.env.CODEX_BINARY || 'codex';

// Optional config profile to layer over ~/.codex/config.toml via `codex -p <name>`.
// Useful when the caller wants a non-default auth/model setup (e.g. Bedrock) for
// the CLI without changing the desktop app's behavior. Read lazily so tests and
// callers can mutate the env between invocations. Unset = no profile flag.
export function getCodexProfile(): string {
  return process.env.CODEX_PROFILE || '';
}

// The internal OpenAICodex wrapper (~/.local/bin/codex) exec's into the native
// codex binary, which it locates via the CODEX_NATIVE_BINARY env var (else a
// fixed libexec path that doesn't exist here). MCP servers are spawned by the
// client WITHOUT the user's interactive shell exports, so CODEX_NATIVE_BINARY
// is typically unset at launch — pin it to the stable `current` symlink so the
// wrapper resolves regardless of how we were started. Honor an explicit value
// if the client already set one.
if (!process.env.CODEX_NATIVE_BINARY) {
  process.env.CODEX_NATIVE_BINARY = path.join(
    os.homedir(), '.codex', 'packages', 'standalone', 'current', 'bin', 'codex',
  );
}

// Defaults mirror ~/.codex/config.toml (Bedrock GPT-5.5 @ xhigh). Codex still
// reads config.toml itself; we only pass overrides when the caller asks for a
// non-default, so an unset model/effort falls through to the user's config.
export const DEFAULT_MODEL = 'openai.gpt-5.5';
export const DEFAULT_REASONING_EFFORT = 'xhigh';
const DEFAULT_TIMEOUT_MS = 600_000; // 10 minutes — GPT-5.5 @ xhigh can be slow

// Sent on auto-resume when a turn truncates mid-thought (preamble only, no
// turn.completed). Nudges codex to finish and emit its final answer.
const RESUME_NUDGE = 'Continue and produce your complete final answer now.';

export const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access'] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

// Models known to be reachable on Bedrock from this box (us-east-2). Codex has
// no `list-models` command — models are config-driven — so codex_list_models
// synthesizes this set plus whatever is in config.toml.
export const KNOWN_MODELS = [
  { model_id: 'openai.gpt-5.5', description: 'GPT-5.5 (default) — strongest reasoning, 1M context', region: 'us-east-2' },
  { model_id: 'openai.gpt-5.4', description: 'GPT-5.4 — prior flagship', region: 'us-east-2' },
  { model_id: 'openai.gpt-oss-120b', description: 'GPT-OSS 120B — open-weight, available in us-west-2', region: 'us-west-2' },
  { model_id: 'openai.gpt-oss-20b', description: 'GPT-OSS 20B — open-weight, smaller', region: 'us-west-2' },
];

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getCodexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

// Extract the top-level `model = "..."` from a config.toml's text. Top-level
// keys precede the first [section] header, so we stop scanning there — a
// `model` inside e.g. [some.table] is not the base default. Tolerates single
// or double quotes and inline `# comments`. Returns null if unset/unreadable.
export function parseTopLevelModel(toml: string): string | null {
  for (const rawLine of toml.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('[')) break; // entered a section — top-level is done
    const m = line.match(/^model\s*=\s*["']([^"']+)["']/);
    if (m) return m[1];
  }
  return null;
}

// The model codex will actually use by default: the active profile overlay's
// `model` wins (that's what `-p <profile>` layers on), else the base config's,
// else our hardcoded fallback. Reads the same files codex reads.
export async function readConfiguredModel(): Promise<string> {
  const home = getCodexHome();
  const profile = getCodexProfile();
  const candidates = [
    profile ? path.join(home, `${profile}.config.toml`) : null,
    path.join(home, 'config.toml'),
  ].filter((p): p is string => p !== null);

  for (const file of candidates) {
    try {
      const text = await fs.readFile(file, 'utf-8');
      const model = parseTopLevelModel(text);
      if (model) return model;
    } catch {
      // missing/unreadable — try the next candidate
    }
  }
  return DEFAULT_MODEL;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CodexUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

interface CodexResponse {
  session_id: string | null;
  response: string;
  model_used: string;
  reasoning_effort: string;
  sandbox: SandboxMode;
  usage: CodexUsage | null;
  exit_code: number | null;
  // True when the turn never reached `turn.completed` even after an auto-resume
  // retry — `response` is then a fragment/preamble, not a final answer.
  incomplete: boolean;
}

interface CodexSession {
  session_id: string;
  cwd: string;
  created_at: string;
  cli_version: string | null;
  model_provider: string | null;
  file: string;
}

// ---------------------------------------------------------------------------
// JSONL Event Stream Parsing
// ---------------------------------------------------------------------------
//
// `codex exec --json` prints one JSON object per line. The events we care about:
//   {"type":"thread.started","thread_id":"<uuid>"}
//   {"type":"item.completed","item":{"type":"agent_message","text":"..."}}
//   {"type":"turn.completed","usage":{...}}
// We tolerate unknown event types and malformed lines (skip them).

export interface ParsedExec {
  threadId: string | null;
  messages: string[];
  usage: CodexUsage | null;
  errorText: string | null;
  // True once a `turn.completed` event is seen. When false, the turn was
  // truncated (codex exited mid-turn) and the last agent_message is only a
  // preamble fragment, NOT the final answer.
  turnCompleted: boolean;
}

export function parseExecJsonl(stdout: string): ParsedExec {
  const result: ParsedExec = {
    threadId: null,
    messages: [],
    usage: null,
    errorText: null,
    turnCompleted: false,
  };

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    let evt: any;
    try {
      evt = JSON.parse(line);
    } catch {
      continue; // not a JSON line (stray output) — skip
    }

    switch (evt?.type) {
      case 'thread.started':
        if (typeof evt.thread_id === 'string') result.threadId = evt.thread_id;
        break;
      case 'item.completed': {
        const item = evt.item;
        if (item?.type === 'agent_message' && typeof item.text === 'string') {
          result.messages.push(item.text);
        }
        break;
      }
      case 'turn.completed':
        result.turnCompleted = true;
        if (evt.usage && typeof evt.usage === 'object') {
          result.usage = {
            input_tokens: evt.usage.input_tokens ?? 0,
            cached_input_tokens: evt.usage.cached_input_tokens ?? 0,
            output_tokens: evt.usage.output_tokens ?? 0,
            reasoning_output_tokens: evt.usage.reasoning_output_tokens ?? 0,
          };
        }
        break;
      case 'turn.failed':
      case 'error':
        // codex surfaces failures as their own event; capture the message.
        result.errorText = evt.error?.message || evt.message || JSON.stringify(evt);
        break;
      default:
        break;
    }
  }

  return result;
}

// The agent's final answer is the last agent_message in the turn.
export function lastMessage(parsed: ParsedExec): string {
  return parsed.messages.length > 0 ? parsed.messages[parsed.messages.length - 1] : '';
}

// ---------------------------------------------------------------------------
// Argument Builders
// ---------------------------------------------------------------------------

export interface ChatOptions {
  message: string;
  sessionId?: string;
  model?: string;
  reasoningEffort?: string;
  sandbox: SandboxMode;
  workingDir?: string;
  skipGitCheck: boolean;
}

// Build args for `codex exec [resume <id>] ...`. Resume does NOT accept -s
// (it inherits the original session's sandbox); a fresh exec does.
export function buildExecArgs(opts: ChatOptions): string[] {
  const resuming = !!opts.sessionId;
  const args: string[] = [];

  // -p <profile> is a global flag and must precede the subcommand. Layers
  // $CODEX_HOME/<name>.config.toml on top of the base config. Set via the
  // CODEX_PROFILE env var on the MCP server.
  const profile = getCodexProfile();
  if (profile) {
    args.push('-p', profile);
  }

  args.push('exec');

  if (resuming) {
    args.push('resume', opts.sessionId!);
  }

  args.push('--json');

  if (opts.skipGitCheck) args.push('--skip-git-repo-check');

  // Sandbox: only on a fresh exec. danger-full-access maps to the bypass flag
  // so approvals are skipped too (the MCP is non-interactive — nothing can
  // answer an approval prompt).
  if (opts.sandbox === 'danger-full-access') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (!resuming) {
    args.push('-s', opts.sandbox);
  }

  if (opts.model && opts.model !== 'auto') {
    args.push('-m', opts.model);
  }

  if (opts.reasoningEffort) {
    args.push('-c', `model_reasoning_effort="${opts.reasoningEffort}"`);
  }

  if (opts.workingDir && !resuming) {
    // -C sets the working root for a fresh session. Resume restores the
    // original cwd from the session file, so don't override it there.
    args.push('-C', opts.workingDir);
  }

  // Prompt is the trailing positional argument.
  args.push(opts.message);
  return args;
}

// ---------------------------------------------------------------------------
// Process Spawning
// ---------------------------------------------------------------------------

function spawnCodex(
  args: string[],
  options: { cwd?: string; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(CODEX_BINARY, args, {
      cwd: options.cwd || process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    proc.on('error', (err) => reject(new Error(`Failed to start codex (${CODEX_BINARY}): ${err.message}`)));

    const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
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

// ---------------------------------------------------------------------------
// Session Discovery (on-disk rollout files)
// ---------------------------------------------------------------------------

// First JSONL line of a rollout file is a session_meta record. Parse it cheaply
// without reading the whole (potentially huge) file.
export async function readSessionMeta(file: string): Promise<CodexSession | null> {
  let firstLine = '';
  try {
    const fh = await fs.open(file, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const chunk = buf.toString('utf-8', 0, bytesRead);
      firstLine = chunk.split('\n')[0] || '';
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }

  try {
    const rec = JSON.parse(firstLine);
    if (rec?.type !== 'session_meta') return null;
    const p = rec.payload || {};
    return {
      session_id: p.id || '',
      cwd: p.cwd || '',
      created_at: p.timestamp || rec.timestamp || '',
      cli_version: p.cli_version || null,
      model_provider: p.model_provider || null,
      file,
    };
  } catch {
    return null;
  }
}

// Walk ~/.codex/sessions/**/rollout-*.jsonl, newest first.
async function listSessionFiles(): Promise<string[]> {
  const root = path.join(getCodexHome(), 'sessions');
  const files: string[] = [];

  async function walk(dir: string): Promise<void> {
    let entries: any[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        files.push(full);
      }
    }
  }

  await walk(root);
  // Filenames embed an ISO timestamp, so lexical sort desc == newest first.
  files.sort().reverse();
  return files;
}

async function findSessionFileById(sessionId: string): Promise<string | null> {
  if (!UUID_REGEX.test(sessionId)) return null;
  const files = await listSessionFiles();
  // Fast path: the uuid is embedded in the filename.
  const byName = files.find((f) => f.includes(sessionId));
  if (byName) return byName;
  // Fallback: scan metas.
  for (const f of files) {
    const meta = await readSessionMeta(f);
    if (meta?.session_id === sessionId) return f;
  }
  return null;
}

// ---------------------------------------------------------------------------
// High-Level Chat Orchestrator
// ---------------------------------------------------------------------------

export async function runCodexChat(opts: {
  message: string;
  sessionId?: string;
  model?: string;
  reasoningEffort?: string;
  sandbox: SandboxMode;
  workingDir?: string;
  skipGitCheck: boolean;
  timeoutMs?: number;
}): Promise<CodexResponse> {
  // Resolve cwd: explicit working_dir wins; else if resuming, use the session's
  // recorded cwd so relative paths and trust levels line up; else process cwd.
  let cwd = opts.workingDir || process.cwd();
  if (opts.sessionId && !opts.workingDir) {
    const file = await findSessionFileById(opts.sessionId);
    if (file) {
      const meta = await readSessionMeta(file);
      if (meta?.cwd) cwd = meta.cwd;
    }
  }

  const model = opts.model || DEFAULT_MODEL;
  const reasoningEffort = opts.reasoningEffort || DEFAULT_REASONING_EFFORT;

  // One codex exec invocation → parsed events + the raw exit info.
  const runOnce = async (sessionId: string | undefined) => {
    const args = buildExecArgs({
      message: sessionId === opts.sessionId ? opts.message : RESUME_NUDGE,
      sessionId,
      model: opts.model, // pass through undefined → config default; explicit → override
      reasoningEffort,
      sandbox: opts.sandbox,
      // workingDir only applies to a fresh exec; on resume codex uses the
      // original cwd and buildExecArgs ignores it.
      workingDir: opts.workingDir,
      skipGitCheck: opts.skipGitCheck,
    });
    const { stdout, stderr, code } = await spawnCodex(args, { cwd, timeoutMs: opts.timeoutMs });
    return { parsed: parseExecJsonl(stdout), stderr, code };
  };

  let { parsed, stderr, code } = await runOnce(opts.sessionId);

  // Truncated turn: codex emitted a preamble agent_message but exited before
  // `turn.completed`. The thread id IS captured, so resume it once with a nudge
  // to produce the final answer. This transparently fixes the common
  // "returns mid-sentence" failure without bothering the caller.
  if (!parsed.turnCompleted && !parsed.errorText && parsed.threadId) {
    const retry = await runOnce(parsed.threadId);
    // Keep the retry only if it got us further (completed, errored, or produced
    // a new message); otherwise fall back to the original parse.
    if (retry.parsed.turnCompleted || retry.parsed.errorText || retry.parsed.messages.length > 0) {
      parsed = { ...retry.parsed, threadId: retry.parsed.threadId || parsed.threadId };
      stderr = retry.stderr;
      code = retry.code;
    }
  }

  const response = lastMessage(parsed);

  // Hard failure: non-zero exit AND nothing usable parsed out.
  if (code !== 0 && !response && !parsed.threadId) {
    const detail = parsed.errorText || stderr.trim() || `codex exited with code ${code}`;
    throw new Error(detail);
  }

  return {
    session_id: parsed.threadId,
    response,
    model_used: model,
    reasoning_effort: reasoningEffort,
    sandbox: opts.sandbox,
    usage: parsed.usage,
    exit_code: code,
    incomplete: !parsed.turnCompleted && !parsed.errorText,
  };
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'codex-mcp',
  version: '1.0.0',
});

// Tool 1: codex_chat
server.tool(
  'codex_chat',
  `Send a prompt to OpenAI Codex (GPT-5.x) via \`codex exec\` and get the agent's final answer. Supports multi-turn conversations via session_id.

DEFAULTS: model=${DEFAULT_MODEL}, reasoning_effort=${DEFAULT_REASONING_EFFORT}, sandbox=read-only.

SESSION RULES:
- First message: omit session_id to start a fresh session. The response includes a session_id (Codex "thread id").
- Follow-ups: pass that session_id to continue. Codex remembers prior turns.
- Use ONLY a session_id returned from YOUR previous codex_chat call. Do not reuse ids from codex_list_sessions (those may be other agents' / interactive sessions).

SANDBOX (controls what Codex may do with model-generated shell commands):
- read-only (default): can read files & run read-only commands, no writes, no network.
- workspace-write: can edit files in the working dir; still no network by default.
- danger-full-access: no sandbox, approvals skipped (maps to --dangerously-bypass-approvals-and-sandbox). Use only in already-isolated environments.
NOTE: on a resumed session the sandbox is inherited from the original session and cannot be changed (except danger-full-access, which always applies the bypass).

REASONING EFFORT: ${REASONING_EFFORTS.join(', ')}. Higher = deeper reasoning but slower/more tokens. Default xhigh is best for hard problems; use max only for the very hardest; drop to low/medium for quick lookups.`,
  {
    message: z.string().describe('The prompt to send to Codex'),
    session_id: z.string().optional().describe('Session/thread id from a previous codex_chat call to continue the conversation'),
    model: z.string().optional().describe(`Model id (default: ${DEFAULT_MODEL}). See codex_list_models.`),
    reasoning_effort: z.enum(REASONING_EFFORTS).optional().describe(`Reasoning effort (default: ${DEFAULT_REASONING_EFFORT})`),
    sandbox: z.enum(SANDBOX_MODES).default('read-only').describe('Sandbox policy for model-generated commands'),
    working_dir: z.string().optional().describe('Working root for the session (fresh sessions only; resume uses the original cwd)'),
    skip_git_check: z.boolean().default(true).describe('Allow running outside a git repo (default true)'),
    timeout_seconds: z.number().optional().describe('Timeout in seconds (default: 600)'),
  },
  async ({ message, session_id, model, reasoning_effort, sandbox, working_dir, skip_git_check, timeout_seconds }) => {
    try {
      const result = await runCodexChat({
        message,
        sessionId: session_id,
        model,
        reasoningEffort: reasoning_effort,
        sandbox,
        workingDir: working_dir,
        skipGitCheck: skip_git_check,
        timeoutMs: timeout_seconds ? timeout_seconds * 1000 : undefined,
      });

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            session_id: result.session_id,
            model_used: result.model_used,
            reasoning_effort: result.reasoning_effort,
            sandbox: result.sandbox,
            response: result.response,
            usage: result.usage,
            response_length: result.response.length,
            ...(result.incomplete ? {
              incomplete: true,
              warning: 'Codex did not finish this turn (no turn.completed) even after an auto-resume. The response above is a partial/preamble fragment, not a final answer. Resume this session_id to continue.',
            } : {}),
          }, null, 2),
        }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text' as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    }
  },
);

// Tool 2: codex_list_sessions
server.tool(
  'codex_list_sessions',
  `List recorded Codex sessions (from ~/.codex/sessions), newest first.
WARNING: these ids are for inspection. For multi-turn chat use the session_id returned by YOUR codex_chat calls, not arbitrary ids from here.`,
  {
    working_dir: z.string().optional().describe('If set, only return sessions whose recorded cwd matches this path'),
    limit: z.number().default(20).describe('Max sessions to return (default 20)'),
  },
  async ({ working_dir, limit }) => {
    try {
      const files = await listSessionFiles();
      const sessions: CodexSession[] = [];
      for (const f of files) {
        if (sessions.length >= limit) break;
        const meta = await readSessionMeta(f);
        if (!meta || !meta.session_id) continue;
        if (working_dir && meta.cwd !== working_dir) continue;
        sessions.push(meta);
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(sessions, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text' as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    }
  },
);

// Tool 3: codex_get_session
server.tool(
  'codex_get_session',
  'Get metadata for a specific Codex session by id (cwd, created time, cli version).',
  {
    session_id: z.string().describe('The session/thread UUID to look up'),
  },
  async ({ session_id }) => {
    try {
      const file = await findSessionFileById(session_id);
      if (!file) {
        return {
          content: [{ type: 'text' as const, text: `Session not found: ${session_id}` }],
          isError: true,
        };
      }
      const meta = await readSessionMeta(file);
      return { content: [{ type: 'text' as const, text: JSON.stringify(meta, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text' as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    }
  },
);

// Tool 4: codex_list_models
server.tool(
  'codex_list_models',
  'List Codex models known to be reachable on this box. Codex has no native list-models command, so this is a curated set MERGED with the model actually configured as default in config.toml (or the active -p profile overlay). The configured default is authoritative; the curated entries are just extra known options.',
  {},
  async () => {
    // The real default comes from the user's config, not a hardcoded constant —
    // so a newly-released model set in config.toml shows up here immediately.
    const configuredModel = await readConfiguredModel();

    const models = KNOWN_MODELS.map((m) => ({
      ...m,
      is_default: m.model_id === configuredModel,
    }));

    // If config points at a model not in the curated list (e.g. a brand-new
    // release), surface it as a first-class entry rather than hiding it.
    if (!models.some((m) => m.model_id === configuredModel)) {
      models.unshift({
        model_id: configuredModel,
        description: 'Configured default (from config.toml / active profile)',
        region: 'unknown',
        is_default: true,
      });
    }

    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({
          models,
          default_model: configuredModel,
          default_reasoning_effort: DEFAULT_REASONING_EFFORT,
        }, null, 2),
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// Entry Point
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Codex MCP server started');
}

// Only auto-start when run as the entry point (so tests can import freely).
// A plain `import.meta.url === file://${argv[1]}` comparison breaks when the
// path is reached through a symlink (here /home/bobrt → /workplace/bobrt):
// import.meta.url is the realpath while argv[1] is the symlinked path, so they
// never match and the server silently never starts. Compare resolved realpaths.
function isInvokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const metaPath = fileURLToPath(import.meta.url);
    return realpathSync(metaPath) === realpathSync(entry);
  } catch {
    // Fallback to the naive comparison if realpath fails (e.g. file removed).
    return import.meta.url === `file://${entry}`;
  }
}

if (isInvokedDirectly()) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}
