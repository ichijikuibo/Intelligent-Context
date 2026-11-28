import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { withTestServer } from '../helpers/http';

const mocks = vi.hoisted(() => ({
  resolveRequestProject: vi.fn(),
  selectContext: vi.fn(),
  assembleContextMessage: vi.fn(),
  executeLearningTool: vi.fn(),
  performSeparateLearningExtraction: vi.fn(),
  getSystemModelConfig: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/proxy/middleware/projectDetect', () => ({
  resolveRequestProject: mocks.resolveRequestProject,
}));
vi.mock('../../src/context/selector', () => ({ selectContext: mocks.selectContext }));
vi.mock('../../src/context/assembler', () => ({ assembleContextMessage: mocks.assembleContextMessage }));
vi.mock('../../src/proxy/tools/executor', () => ({ executeLearningTool: mocks.executeLearningTool }));
vi.mock('../../src/proxy/upstream', () => ({
  performSeparateLearningExtraction: mocks.performSeparateLearningExtraction,
}));
vi.mock('../../src/config/systemModels', () => ({ getSystemModelConfig: mocks.getSystemModelConfig }));
vi.mock('../../src/utils/logger', () => ({ logger: mocks.logger }));

import {
  createAgentHooksRouter,
  clampMaxChars,
  sanitizeTranscript,
  truncateToChars,
  DEFAULT_MAX_CONTEXT_CHARS,
} from '../../src/api/routes/agentHooks';

const PROJECT = { id: 'p1', name: 'Demo', rootPath: '/repos/demo' };

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/hooks', createAgentHooksRouter());
  return app;
}

async function post(request: (path: string, init?: RequestInit) => Promise<Response>, path: string, body: unknown) {
  const response = await request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-project-root': '/repos/demo' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

describe('agent hook helpers', () => {
  it('clamps the context budget to what Claude Code accepts', () => {
    expect(clampMaxChars(undefined)).toBe(DEFAULT_MAX_CONTEXT_CHARS);
    expect(clampMaxChars(50_000)).toBe(DEFAULT_MAX_CONTEXT_CHARS);
    expect(clampMaxChars(10)).toBe(500);
    expect(clampMaxChars(2_000)).toBe(2_000);
  });

  it('truncates on a line boundary and marks the cut', () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    const out = truncateToChars(text, 600);
    expect(out.length).toBeLessThanOrEqual(600);
    expect(out).toMatch(/truncated/);
    expect(truncateToChars('short', 600)).toBe('short');
  });

  it('keeps only user and assistant text messages', () => {
    const out = sanitizeTranscript([
      { role: 'system', content: 'x' },
      { role: 'user', content: '  hi  ' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: 'reply' },
      null,
      { role: 'tool', content: 'y' },
    ]);
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'reply' },
    ]);
    expect(sanitizeTranscript('nope')).toEqual([]);
  });

  it('keeps the opening prompt when capping a long transcript', () => {
    const raw = [{ role: 'user', content: 'task' }];
    for (let i = 0; i < 120; i++) raw.push({ role: i % 2 ? 'user' : 'assistant', content: `m${i}` });
    const out = sanitizeTranscript(raw);
    expect(out).toHaveLength(80);
    expect(out[0]).toEqual({ role: 'user', content: 'task' });
    expect(out[79]!.content).toBe('m119');
  });
});

describe('POST /api/hooks/context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveRequestProject.mockResolvedValue({ kind: 'project', project: PROJECT, source: 'header' });
  });

  it('returns the assembled context for the detected project', async () => {
    mocks.selectContext.mockResolvedValue({ candidates: [{ id: 'c1' }], method: 'descriptor+auto', latencyMs: 5 });
    mocks.assembleContextMessage.mockReturnValue('## Demo knowledge\n- fact');

    await withTestServer(createApp(), async ({ request }) => {
      const { status, body } = await post(request, '/api/hooks/context', { prompt: 'how does auth work', sessionId: 's1' });
      expect(status).toBe(200);
      expect(body.context).toBe('## Demo knowledge\n- fact');
      expect(body.project).toMatchObject({ id: 'p1', source: 'header' });
      expect(mocks.selectContext).toHaveBeenCalledWith(
        'p1',
        [{ role: 'user', content: 'how does auth work' }],
        'claude-code',
        expect.any(String),
        undefined,
        's1',
      );
    });
  });

  it('caps context at the requested budget', async () => {
    mocks.selectContext.mockResolvedValue({ candidates: [{ id: 'c1' }], method: 'm', latencyMs: 1 });
    mocks.assembleContextMessage.mockReturnValue('x\n'.repeat(5_000));

    await withTestServer(createApp(), async ({ request }) => {
      const { body } = await post(request, '/api/hooks/context', { prompt: 'something long enough', maxChars: 1_000 });
      expect(body.context.length).toBeLessThanOrEqual(1_000);
    });
  });

  it('returns empty context for an empty prompt without selecting', async () => {
    await withTestServer(createApp(), async ({ request }) => {
      const { status, body } = await post(request, '/api/hooks/context', { prompt: '   ' });
      expect(status).toBe(200);
      expect(body.context).toBe('');
      expect(mocks.selectContext).not.toHaveBeenCalled();
    });
  });

  it('returns empty context when no project is accessible', async () => {
    mocks.resolveRequestProject.mockResolvedValue({ kind: 'forbidden' });
    await withTestServer(createApp(), async ({ request }) => {
      const { body } = await post(request, '/api/hooks/context', { prompt: 'how does auth work' });
      expect(body).toMatchObject({ project: null, context: '' });
      expect(mocks.selectContext).not.toHaveBeenCalled();
    });
  });

  it('fails soft when selection throws', async () => {
    mocks.selectContext.mockRejectedValue(new Error('provider down'));
    await withTestServer(createApp(), async ({ request }) => {
      const { status, body } = await post(request, '/api/hooks/context', { prompt: 'how does auth work' });
      expect(status).toBe(200);
      expect(body).toMatchObject({ context: '', error: 'context_selection_failed' });
    });
  });
});

describe('POST /api/hooks/extract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveRequestProject.mockResolvedValue({ kind: 'project', project: PROJECT, source: 'header' });
    mocks.getSystemModelConfig.mockReturnValue({ learning: 'gpt-4o-mini', summarizer: 'other' });
    mocks.performSeparateLearningExtraction.mockResolvedValue(undefined);
  });

  it('accepts the turn and extracts with the last assistant message as the response', async () => {
    await withTestServer(createApp(), async ({ request }) => {
      const { status, body } = await post(request, '/api/hooks/extract', {
        sessionId: 's1',
        messages: [
          { role: 'user', content: 'explain auth' },
          { role: 'assistant', content: '[tool call Read] {"file_path":"src/auth.ts"}' },
          { role: 'user', content: '[tool result]\nexport function auth() {}' },
          { role: 'assistant', content: 'Auth uses API keys.' },
        ],
      });
      expect(status).toBe(202);
      expect(body).toMatchObject({ accepted: true, project: { id: 'p1' } });
    });

    expect(mocks.performSeparateLearningExtraction).toHaveBeenCalledWith(
      expect.objectContaining({
        learningModel: 'gpt-4o-mini',
        visibleResponseText: 'Auth uses API keys.',
        projectId: 'p1',
        sessionId: 's1',
        requestMessages: [
          { role: 'user', content: 'explain auth' },
          { role: 'assistant', content: '[tool call Read] {"file_path":"src/auth.ts"}' },
          { role: 'user', content: '[tool result]\nexport function auth() {}' },
        ],
      }),
    );
  });

  it('falls back to the summarizer model', async () => {
    mocks.getSystemModelConfig.mockReturnValue({ learning: '', summarizer: 'sum-model' });
    await withTestServer(createApp(), async ({ request }) => {
      await post(request, '/api/hooks/extract', { messages: [{ role: 'assistant', content: 'a fact' }] });
    });
    expect(mocks.performSeparateLearningExtraction).toHaveBeenCalledWith(
      expect.objectContaining({ learningModel: 'sum-model' }),
    );
  });

  it('declines when no learning or summarizer model is configured', async () => {
    mocks.getSystemModelConfig.mockReturnValue({ learning: '', summarizer: '' });
    await withTestServer(createApp(), async ({ request }) => {
      const { body } = await post(request, '/api/hooks/extract', { messages: [{ role: 'assistant', content: 'x' }] });
      expect(body).toEqual({ accepted: false, reason: 'no_learning_model' });
    });
    expect(mocks.performSeparateLearningExtraction).not.toHaveBeenCalled();
  });

  it('declines a transcript with no assistant message', async () => {
    await withTestServer(createApp(), async ({ request }) => {
      const { body } = await post(request, '/api/hooks/extract', { messages: [{ role: 'user', content: 'x' }] });
      expect(body).toEqual({ accepted: false, reason: 'no_assistant_message' });
    });
  });
});

describe('POST /api/hooks/session-start', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveRequestProject.mockResolvedValue({ kind: 'project', project: PROJECT, source: 'header' });
  });

  it('lists the largest knowledge areas', async () => {
    mocks.executeLearningTool.mockResolvedValue({
      success: true,
      result: {
        categories: [
          { category: 'auth', summaryCount: 1, unsummarizedChunkCount: 1 },
          { category: 'proxy', summaryCount: 4, unsummarizedChunkCount: 3 },
        ],
      },
    });
    await withTestServer(createApp(), async ({ request }) => {
      const { body } = await post(request, '/api/hooks/session-start', {});
      expect(body.context).toMatch(/project "Demo"/);
      expect(body.context).toMatch(/proxy \(7\), auth \(2\)/);
    });
  });

  it('says when the project has no knowledge yet', async () => {
    mocks.executeLearningTool.mockResolvedValue({ success: true, result: { categories: [] } });
    await withTestServer(createApp(), async ({ request }) => {
      const { body } = await post(request, '/api/hooks/session-start', {});
      expect(body.context).toMatch(/No knowledge has been stored/);
    });
  });
});
