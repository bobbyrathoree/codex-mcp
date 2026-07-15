import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  parseExecJsonl,
  lastMessage,
  buildExecArgs,
  readSessionMeta,
  parseTopLevelModel,
  DEFAULT_MODEL,
} from './index.js';

// ---------------------------------------------------------------------------
// parseExecJsonl — real JSONL captured from `codex exec --json` POCs
// ---------------------------------------------------------------------------

const REAL_JSONL = [
  '{"type":"thread.started","thread_id":"019eeb96-12b6-7c31-a020-88106f079b6d"}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"banana"}}',
  '{"type":"turn.completed","usage":{"input_tokens":27117,"cached_input_tokens":0,"output_tokens":39,"reasoning_output_tokens":32}}',
].join('\n');

describe('parseExecJsonl', () => {
  it('extracts thread id, message, and usage from real event stream', () => {
    const p = parseExecJsonl(REAL_JSONL);
    expect(p.threadId).toBe('019eeb96-12b6-7c31-a020-88106f079b6d');
    expect(p.messages).toEqual(['banana']);
    expect(p.usage).toEqual({
      input_tokens: 27117,
      cached_input_tokens: 0,
      output_tokens: 39,
      reasoning_output_tokens: 32,
    });
    expect(p.errorText).toBeNull();
  });

  it('tolerates blank lines and non-JSON garbage', () => {
    const noisy = [
      '',
      'warning: Codex could not find bubblewrap on PATH.',
      '{"type":"thread.started","thread_id":"abc"}',
      '   ',
      'not json at all',
      '{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}',
    ].join('\n');
    const p = parseExecJsonl(noisy);
    expect(p.threadId).toBe('abc');
    expect(p.messages).toEqual(['hi']);
  });

  it('keeps the last of multiple agent messages', () => {
    const multi = [
      '{"type":"item.completed","item":{"type":"agent_message","text":"first"}}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"second"}}',
    ].join('\n');
    const p = parseExecJsonl(multi);
    expect(p.messages).toEqual(['first', 'second']);
    expect(lastMessage(p)).toBe('second');
  });

  it('ignores non-agent_message items', () => {
    const p = parseExecJsonl(
      '{"type":"item.completed","item":{"type":"reasoning","text":"thinking"}}',
    );
    expect(p.messages).toEqual([]);
    expect(lastMessage(p)).toBe('');
  });

  it('captures failure events', () => {
    const p = parseExecJsonl('{"type":"turn.failed","error":{"message":"model unavailable"}}');
    expect(p.errorText).toBe('model unavailable');
  });

  it('marks turnCompleted true only when turn.completed fired', () => {
    expect(parseExecJsonl(REAL_JSONL).turnCompleted).toBe(true);
  });

  it('marks turnCompleted false for a truncated turn (preamble only, no turn.completed)', () => {
    // The real-world failure: codex emits a preamble agent_message then exits
    // before producing the answer + turn.completed (usage stays null).
    const truncated = [
      '{"type":"thread.started","thread_id":"019efcc5-755e-7900-bc02-7a25fb61105d"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"I\'m checking whether that affects the long-run agents..."}}',
    ].join('\n');
    const p = parseExecJsonl(truncated);
    expect(p.threadId).toBe('019efcc5-755e-7900-bc02-7a25fb61105d');
    expect(lastMessage(p)).toContain("I'm checking");
    expect(p.turnCompleted).toBe(false);
    expect(p.usage).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// buildExecArgs
// ---------------------------------------------------------------------------

describe('buildExecArgs', () => {
  const base = { message: 'hello', sandbox: 'read-only' as const, skipGitCheck: true };

  it('builds a fresh exec with sandbox, effort, and prompt last', () => {
    const args = buildExecArgs({ ...base, reasoningEffort: 'xhigh' });
    expect(args[0]).toBe('exec');
    expect(args).toContain('--json');
    expect(args).toContain('--skip-git-repo-check');
    expect(args).toContain('-s');
    expect(args).toContain('read-only');
    expect(args).toContain('-c');
    expect(args).toContain('model_reasoning_effort="xhigh"');
    expect(args[args.length - 1]).toBe('hello');
    expect(args).not.toContain('resume');
  });

  it('builds a resume that omits -s and -C but keeps resume <id>', () => {
    const args = buildExecArgs({
      ...base,
      sessionId: '019eeb96-12b6-7c31-a020-88106f079b6d',
      workingDir: '/tmp/should-be-ignored',
      reasoningEffort: 'high',
    });
    expect(args.slice(0, 3)).toEqual(['exec', 'resume', '019eeb96-12b6-7c31-a020-88106f079b6d']);
    expect(args).not.toContain('-s');
    expect(args).not.toContain('-C');
    expect(args[args.length - 1]).toBe('hello');
  });

  it('maps danger-full-access to the bypass flag (fresh)', () => {
    const args = buildExecArgs({ ...base, sandbox: 'danger-full-access' });
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).not.toContain('-s');
  });

  it('maps danger-full-access to the bypass flag (resume)', () => {
    const args = buildExecArgs({ ...base, sessionId: 'abc', sandbox: 'danger-full-access' });
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('adds -C for a fresh session with working_dir', () => {
    const args = buildExecArgs({ ...base, workingDir: '/workplace/foo' });
    const idx = args.indexOf('-C');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('/workplace/foo');
  });

  it('passes -m only for an explicit non-auto model', () => {
    expect(buildExecArgs({ ...base, model: 'openai.gpt-5.4' })).toContain('openai.gpt-5.4');
    expect(buildExecArgs({ ...base, model: 'auto' })).not.toContain('-m');
    expect(buildExecArgs({ ...base })).not.toContain('-m');
  });

  it('prepends -p <profile> when CODEX_PROFILE is set', () => {
    const prev = process.env.CODEX_PROFILE;
    process.env.CODEX_PROFILE = 'bedrock';
    try {
      const args = buildExecArgs({ ...base });
      expect(args.slice(0, 3)).toEqual(['-p', 'bedrock', 'exec']);
    } finally {
      if (prev === undefined) delete process.env.CODEX_PROFILE;
      else process.env.CODEX_PROFILE = prev;
    }
  });
});

// ---------------------------------------------------------------------------
// readSessionMeta — write a temp rollout file and parse it
// ---------------------------------------------------------------------------

describe('readSessionMeta', () => {
  let dir: string;
  let goodFile: string;
  let badFile: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-mcp-test-'));
    goodFile = path.join(dir, 'rollout-2026-06-21T18-00-00-019eeb96-12b6-7c31-a020-88106f079b6d.jsonl');
    const meta = {
      timestamp: '2026-06-21T18:00:01.000Z',
      type: 'session_meta',
      payload: {
        id: '019eeb96-12b6-7c31-a020-88106f079b6d',
        timestamp: '2026-06-21T18:00:00.000Z',
        cwd: '/workplace/bobrt/foo',
        cli_version: '0.136.0',
        model_provider: 'amazon-bedrock',
      },
    };
    await fs.writeFile(goodFile, JSON.stringify(meta) + '\n{"type":"turn.started"}\n');

    badFile = path.join(dir, 'rollout-2026-06-21T18-05-00-deadbeef.jsonl');
    await fs.writeFile(badFile, '{"type":"turn.started"}\n');
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('parses fields from the session_meta first line', async () => {
    const meta = await readSessionMeta(goodFile);
    expect(meta).not.toBeNull();
    expect(meta!.session_id).toBe('019eeb96-12b6-7c31-a020-88106f079b6d');
    expect(meta!.cwd).toBe('/workplace/bobrt/foo');
    expect(meta!.cli_version).toBe('0.136.0');
    expect(meta!.model_provider).toBe('amazon-bedrock');
  });

  it('returns null when first line is not session_meta', async () => {
    expect(await readSessionMeta(badFile)).toBeNull();
  });

  it('returns null for a missing file', async () => {
    expect(await readSessionMeta(path.join(dir, 'nope.jsonl'))).toBeNull();
  });
});

describe('defaults', () => {
  it('defaults to GPT-5.5', () => {
    expect(DEFAULT_MODEL).toBe('openai.gpt-5.5');
  });
});

// ---------------------------------------------------------------------------
// parseTopLevelModel — read the base default from config.toml text
// ---------------------------------------------------------------------------

describe('parseTopLevelModel', () => {
  it('reads a top-level model set before the first section', () => {
    const toml = 'model = "openai.gpt-5.6-sol"\nmodel_reasoning_effort = "high"\n\n[some.table]\nx = 1\n';
    expect(parseTopLevelModel(toml)).toBe('openai.gpt-5.6-sol');
  });

  it('accepts single quotes and trailing inline comments', () => {
    expect(parseTopLevelModel("model = 'gpt-5.6-luna'  # active\n")).toBe('gpt-5.6-luna');
  });

  it('ignores a model key that appears only inside a section', () => {
    const toml = 'personality = "pragmatic"\n\n[model_providers.amazon-bedrock]\nmodel = "should-not-win"\n';
    expect(parseTopLevelModel(toml)).toBeNull();
  });

  it('returns null when no model key is present', () => {
    expect(parseTopLevelModel('approval_policy = "on-request"\n')).toBeNull();
  });

  it('does not match model_reasoning_effort or other model-prefixed keys', () => {
    expect(parseTopLevelModel('model_reasoning_effort = "high"\n')).toBeNull();
  });
});
