import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM script without type declarations
import { frameContext, parseLastTurn, readConfig, workspaceHeaders } from '../../claude-code-plugin/scripts/ic-hook.mjs';

const line = (entry: unknown) => JSON.stringify(entry);

describe('ic-hook readConfig', () => {
  it('reads plugin options exported by Claude Code', () => {
    const config = readConfig({
      CLAUDE_PLUGIN_OPTION_MANAGEMENT_URL: 'http://ic.local:9090/',
      CLAUDE_PLUGIN_OPTION_API_KEY: 'key-1',
      CLAUDE_PLUGIN_OPTION_INJECT_CONTEXT: 'false',
      CLAUDE_PLUGIN_OPTION_MAX_CONTEXT_CHARS: '4000',
    });
    expect(config).toEqual({
      baseUrl: 'http://ic.local:9090',
      apiKey: 'key-1',
      injectContext: false,
      extractLearnings: true,
      maxContextChars: 4000,
    });
  });

  it('falls back to IC_* env vars and defaults, ignoring unexpanded placeholders', () => {
    const config = readConfig({
      CLAUDE_PLUGIN_OPTION_API_KEY: '${user_config.api_key}',
      IC_API_KEY: 'env-key',
    });
    expect(config.baseUrl).toBe('http://localhost:9090');
    expect(config.apiKey).toBe('env-key');
    expect(config.injectContext).toBe(true);
    expect(config.maxContextChars).toBe(9500);
  });
});

describe('ic-hook workspaceHeaders', () => {
  it('sends the project detection headers', () => {
    const headers = workspaceHeaders(
      { cwd: '/repos/demo-app', session_id: 'abc' },
      { apiKey: 'k' },
      'main',
    );
    expect(headers).toMatchObject({
      'X-Project-Root': '/repos/demo-app',
      'X-IC-Project-Name': 'demo-app',
      'X-IC-Branch': 'main',
      'X-Session-Id': 'abc',
      Authorization: 'Bearer k',
    });
  });

  it('omits auth and branch when absent', () => {
    const headers = workspaceHeaders({ cwd: '/r' }, { apiKey: '' }, '');
    expect(headers.Authorization).toBeUndefined();
    expect(headers['X-IC-Branch']).toBeUndefined();
  });
});

describe('ic-hook frameContext', () => {
  it('frames context as reference facts and respects the budget', () => {
    const framed = frameContext('fact one', 9500);
    expect(framed).toMatch(/^Intelligent Context:/);
    expect(framed).toMatch(/fact one$/);
    expect(frameContext('x'.repeat(20_000), 1000).length).toBe(1000);
  });
});

describe('ic-hook parseLastTurn', () => {
  it('keeps only the last turn, with tool calls and truncated tool results', () => {
    const transcript = [
      line({ type: 'user', message: { role: 'user', content: 'old prompt' } }),
      line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] } }),
      line({ type: 'user', message: { role: 'user', content: 'how does auth work?' } }),
      line({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hidden' },
            { type: 'text', text: 'Reading the file.' },
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/auth.ts' } },
          ],
        },
      }),
      line({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a'.repeat(3000) }] },
      }),
      line({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta noise' } }),
      line({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'subagent' }] } }),
      line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Auth uses API keys.' }] } }),
      'not json',
      line({ type: 'system', subtype: 'x' }),
    ].join('\n');

    const { messages, toolResultCount } = parseLastTurn(transcript);
    expect(toolResultCount).toBe(1);
    expect(messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(messages[0].content).toBe('how does auth work?');
    expect(messages[1].content).toContain('Reading the file.');
    expect(messages[1].content).toContain('[tool call Read] {"file_path":"src/auth.ts"}');
    expect(messages[1].content).not.toContain('hidden');
    expect(messages[2].content.startsWith('[tool result]')).toBe(true);
    expect(messages[2].content.length).toBeLessThan(1700);
    expect(messages[3].content).toBe('Auth uses API keys.');
    expect(JSON.stringify(messages)).not.toMatch(/meta noise|subagent|old prompt/);
  });

  it('keeps the prompt when capping a long turn', () => {
    const entries = [line({ type: 'user', message: { role: 'user', content: 'the task' } })];
    for (let i = 0; i < 100; i++) {
      entries.push(line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { i } }] } }));
      entries.push(line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: `r${i}` }] } }));
    }
    const { messages } = parseLastTurn(entries.join('\n'));
    expect(messages).toHaveLength(60);
    expect(messages[0].content).toBe('the task');
    expect(messages[59].content).toContain('r99');
  });

  it('returns nothing when there is no user prompt', () => {
    expect(parseLastTurn('')).toEqual({ messages: [], toolResultCount: 0 });
  });
});
