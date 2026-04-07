import { describe, it, expect, vi } from 'vitest';
import { parseCodexJsonl, buildExecArgs, buildResumeArgs, getCodexHome, CODEX_BINARY } from './index.js';

describe('constants', () => {
  it('CODEX_BINARY defaults to codex', () => {
    expect(CODEX_BINARY).toBe('codex');
  });
});

describe('getCodexHome', () => {
  it('returns CODEX_HOME env var when set', () => {
    const original = process.env.CODEX_HOME;
    process.env.CODEX_HOME = '/custom/codex/home';
    expect(getCodexHome()).toBe('/custom/codex/home');
    if (original !== undefined) {
      process.env.CODEX_HOME = original;
    } else {
      delete process.env.CODEX_HOME;
    }
  });

  it('falls back to ~/.codex when env var is not set', () => {
    const original = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    const home = getCodexHome();
    expect(home).toMatch(/\.codex$/);
    if (original !== undefined) {
      process.env.CODEX_HOME = original;
    }
  });
});

describe('buildExecArgs', () => {
  it('builds readonly args with -s read-only', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'readonly' });
    expect(args).toContain('-s');
    expect(args).toContain('read-only');
    expect(args).not.toContain('--full-auto');
  });

  it('builds yolo args with --full-auto', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'yolo' });
    expect(args).toContain('--full-auto');
    expect(args).not.toContain('-s');
  });

  it('always includes --json and --skip-git-repo-check', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'readonly' });
    expect(args).toContain('--json');
    expect(args).toContain('--skip-git-repo-check');
  });

  it('starts with exec subcommand', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'readonly' });
    expect(args[0]).toBe('exec');
  });

  it('includes model flag when provided', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'readonly', model: 'gpt-5.4' });
    const mIdx = args.indexOf('-m');
    expect(mIdx).toBeGreaterThan(-1);
    expect(args[mIdx + 1]).toBe('gpt-5.4');
  });

  it('omits model flag when not provided', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'readonly' });
    expect(args).not.toContain('-m');
  });

  it('includes reasoning_effort via -c flag', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'readonly', reasoningEffort: 'xhigh' });
    const cIdx = args.indexOf('-c');
    expect(cIdx).toBeGreaterThan(-1);
    expect(args[cIdx + 1]).toBe('model_reasoning_effort="xhigh"');
  });

  it('omits reasoning_effort when not provided', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'readonly' });
    expect(args.filter(a => a.includes('model_reasoning_effort'))).toHaveLength(0);
  });

  it('includes working_dir with -C flag', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'readonly', workingDir: '/some/dir' });
    const cIdx = args.indexOf('-C');
    expect(cIdx).toBeGreaterThan(-1);
    expect(args[cIdx + 1]).toBe('/some/dir');
  });

  it('omits -C when no working_dir', () => {
    const args = buildExecArgs({ message: 'hello', mode: 'readonly' });
    expect(args).not.toContain('-C');
  });

  it('message is the last argument', () => {
    const args = buildExecArgs({ message: 'test prompt', mode: 'readonly', model: 'gpt-5.4', workingDir: '/tmp' });
    expect(args[args.length - 1]).toBe('test prompt');
  });
});

describe('buildResumeArgs', () => {
  it('starts with exec resume subcommand', () => {
    const args = buildResumeArgs({ sessionId: 'abc-123', message: 'hello', mode: 'readonly' });
    expect(args[0]).toBe('exec');
    expect(args[1]).toBe('resume');
  });

  it('always includes --json and --skip-git-repo-check', () => {
    const args = buildResumeArgs({ sessionId: 'abc-123', message: 'hello', mode: 'readonly' });
    expect(args).toContain('--json');
    expect(args).toContain('--skip-git-repo-check');
  });

  it('readonly mode does NOT include -s flag', () => {
    const args = buildResumeArgs({ sessionId: 'abc-123', message: 'hello', mode: 'readonly' });
    expect(args).not.toContain('-s');
    expect(args).not.toContain('read-only');
  });

  it('yolo mode includes --full-auto', () => {
    const args = buildResumeArgs({ sessionId: 'abc-123', message: 'hello', mode: 'yolo' });
    expect(args).toContain('--full-auto');
  });

  it('does NOT include -C flag (resume does not support it)', () => {
    const args = buildResumeArgs({ sessionId: 'abc-123', message: 'hello', mode: 'readonly' });
    expect(args).not.toContain('-C');
  });

  it('includes model flag when provided', () => {
    const args = buildResumeArgs({ sessionId: 'abc-123', message: 'hello', mode: 'readonly', model: 'o3' });
    const mIdx = args.indexOf('-m');
    expect(mIdx).toBeGreaterThan(-1);
    expect(args[mIdx + 1]).toBe('o3');
  });

  it('includes reasoning_effort via -c flag', () => {
    const args = buildResumeArgs({ sessionId: 'abc-123', message: 'hello', mode: 'readonly', reasoningEffort: 'high' });
    const cIdx = args.indexOf('-c');
    expect(cIdx).toBeGreaterThan(-1);
    expect(args[cIdx + 1]).toBe('model_reasoning_effort="high"');
  });

  it('omits reasoning_effort when not provided', () => {
    const args = buildResumeArgs({ sessionId: 'abc-123', message: 'hello', mode: 'readonly' });
    expect(args.filter(a => a.includes('model_reasoning_effort'))).toHaveLength(0);
  });

  it('session_id and message are last two positional args', () => {
    const args = buildResumeArgs({ sessionId: 'abc-123', message: 'test prompt', mode: 'yolo', model: 'gpt-5.4' });
    expect(args[args.length - 2]).toBe('abc-123');
    expect(args[args.length - 1]).toBe('test prompt');
  });
});

describe('parseCodexJsonl', () => {
  it('parses complete JSONL output', () => {
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Hello world"}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":50,"output_tokens":20}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.threadId).toBe('abc-123');
    expect(result.messages).toEqual(['Hello world']);
    expect(result.actions).toEqual([]);
    expect(result.usage).toEqual({ input_tokens: 100, cached_input_tokens: 50, output_tokens: 20 });
  });

  it('concatenates multiple agent_message items', () => {
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"First part."}}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Second part."}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":20}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.messages).toEqual(['First part.', 'Second part.']);
  });

  it('collects file_change actions', () => {
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      '{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"/tmp/test.txt","kind":"add"}],"status":"completed"}}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].type).toBe('file_change');
    expect(result.actions[0].changes).toEqual([{ path: '/tmp/test.txt', kind: 'add' }]);
  });

  it('collects command_execution actions', () => {
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      '{"type":"item.completed","item":{"type":"command_execution","command":"ls -la","exit_code":0,"aggregated_output":"file1\\nfile2\\n"}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].type).toBe('command_execution');
    expect(result.actions[0].command).toBe('ls -la');
    expect(result.actions[0].exit_code).toBe(0);
    expect(result.actions[0].output).toBe('file1\nfile2\n');
  });

  it('handles output with both actions and messages', () => {
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Creating file..."}}',
      '{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"test.txt","kind":"add"}],"status":"completed"}}',
      '{"type":"item.completed","item":{"type":"command_execution","command":"cat test.txt","exit_code":0,"aggregated_output":"hello"}}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Done!"}}',
      '{"type":"turn.completed","usage":{"input_tokens":200,"cached_input_tokens":100,"output_tokens":30}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.messages).toEqual(['Creating file...', 'Done!']);
    expect(result.actions).toHaveLength(2);
    expect(result.actions[0].type).toBe('file_change');
    expect(result.actions[1].type).toBe('command_execution');
  });

  it('handles empty response (thread started but no messages)', () => {
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      '{"type":"turn.started"}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":0}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.threadId).toBe('abc-123');
    expect(result.messages).toEqual([]);
    expect(result.usage!.output_tokens).toBe(0);
  });

  it('skips malformed JSON lines gracefully', () => {
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      'not valid json',
      'ERROR: some stderr leak',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Hello"}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.threadId).toBe('abc-123');
    expect(result.messages).toEqual(['Hello']);
  });

  it('throws on empty output', () => {
    expect(() => parseCodexJsonl('')).toThrow('No thread.started event');
  });

  it('throws on output with no thread.started', () => {
    const output = '{"type":"item.completed","item":{"type":"agent_message","text":"orphan"}}';
    expect(() => parseCodexJsonl(output)).toThrow('No thread.started event');
  });

  it('handles response text containing JSON-like braces', () => {
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Here is code: const obj = { key: \\"value\\" };"}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.messages[0]).toContain('{ key:');
  });

  it('handles very long response text', () => {
    const longText = 'x'.repeat(10000);
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      `{"type":"item.completed","item":{"type":"agent_message","text":"${longText}"}}`,
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.messages[0].length).toBe(10000);
  });

  it('handles missing usage in turn.completed', () => {
    const output = [
      '{"type":"thread.started","thread_id":"abc-123"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Hello"}}',
      '{"type":"turn.completed"}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.usage).toBeNull();
  });

  it('parses real codex output format', () => {
    const output = [
      '{"type":"thread.started","thread_id":"019d5a34-dba7-7880-bd30-c4797d5b2444"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"pong"}}',
      '{"type":"turn.completed","usage":{"input_tokens":16960,"cached_input_tokens":4480,"output_tokens":29}}',
    ].join('\n');

    const result = parseCodexJsonl(output);
    expect(result.threadId).toBe('019d5a34-dba7-7880-bd30-c4797d5b2444');
    expect(result.messages).toEqual(['pong']);
    expect(result.usage).toEqual({
      input_tokens: 16960,
      cached_input_tokens: 4480,
      output_tokens: 29,
    });
  });
});
