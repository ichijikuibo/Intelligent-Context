/**
 * Endpoints for agent lifecycle hooks (used by the Claude Code plugin).
 *
 * Clients that cannot be proxied — e.g. Claude Code signed in with a Claude
 * subscription — still get the proxy's two core behaviours through hooks:
 *
 *   POST /api/hooks/session-start  → short orientation for the detected project
 *   POST /api/hooks/context        → selected context for a prompt (injection)
 *   POST /api/hooks/extract        → learn from a finished turn (extraction)
 *
 * Every endpoint resolves the project with the same detection chain as the
 * proxy (`X-Project-Root`, `X-IC-Project-Name`, …), and every endpoint is
 * fail-soft: hooks must never break the user's session, so "nothing to add"
 * is a normal 200 response rather than an error.
 */
import { Router, type Request, type Response } from 'express';
import { resolveRequestProject } from '../../proxy/middleware/projectDetect';
import { selectContext } from '../../context/selector';
import { assembleContextMessage } from '../../context/assembler';
import { executeLearningTool } from '../../proxy/tools/executor';
import { performSeparateLearningExtraction } from '../../proxy/upstream';
import { getSystemModelConfig } from '../../config/systemModels';
import type { ChatMessage } from '../../proxy/adapters/adapter';
import { estimateTokens } from '../../utils/tokens';
import { logger } from '../../utils/logger';

/** Claude Code caps hook-injected context at 10,000 characters. */
export const DEFAULT_MAX_CONTEXT_CHARS = 9_500;
const MIN_CONTEXT_CHARS = 500;
const MAX_EXTRACT_MESSAGES = 80;
const MAX_EXTRACT_MESSAGE_CHARS = 8_000;

type HookProject = { id: string; name: string; source: string };

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function newRequestId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Clamp a client-requested character budget to something Claude Code accepts. */
export function clampMaxChars(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_MAX_CONTEXT_CHARS;
  return Math.min(DEFAULT_MAX_CONTEXT_CHARS, Math.max(MIN_CONTEXT_CHARS, n));
}

/** Trim text to a character budget on a line boundary where possible. */
export function truncateToChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n…(truncated — use the intelligent-context MCP tools for more)';
  const budget = Math.max(0, maxChars - marker.length);
  const cut = text.slice(0, budget);
  const lastBreak = cut.lastIndexOf('\n');
  return (lastBreak > budget * 0.6 ? cut.slice(0, lastBreak) : cut) + marker;
}

/** Keep only well-formed user/assistant messages, newest last, bounded in size. */
export function sanitizeTranscript(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const messages: ChatMessage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const role = (entry as { role?: unknown }).role;
    const content = str((entry as { content?: unknown }).content).trim();
    if ((role !== 'user' && role !== 'assistant') || !content) continue;
    messages.push({ role, content: content.slice(0, MAX_EXTRACT_MESSAGE_CHARS) });
  }
  if (messages.length <= MAX_EXTRACT_MESSAGES) return messages;
  // Keep the opening prompt (it states the task) plus the most recent messages.
  return [messages[0]!, ...messages.slice(-(MAX_EXTRACT_MESSAGES - 1))];
}

/** Resolve the project for a hook request; null means "no project, do nothing". */
async function resolveHookProject(req: Request): Promise<HookProject | null> {
  const resolution = await resolveRequestProject(req, { autoCreate: false });
  if (resolution.kind !== 'project') return null;
  return { id: resolution.project.id, name: resolution.project.name, source: resolution.source };
}

function sessionIdOf(req: Request): string | undefined {
  const body = req.body as Record<string, unknown> | undefined;
  const fromBody = str(body?.sessionId).trim();
  const fromHeader = str(req.headers['x-session-id']).trim();
  return fromBody || fromHeader || undefined;
}

export function createAgentHooksRouter(): Router {
  const router = Router();

  // ── Session start: orientation, not bulk context ─────────────────────────
  router.post('/session-start', async (req: Request, res: Response) => {
    const project = await resolveHookProject(req);
    if (!project) {
      res.json({ project: null, context: '' });
      return;
    }

    let categories: Array<{ category: string; summaryCount: number; unsummarizedChunkCount: number }> = [];
    try {
      const result = await executeLearningTool('ic_list_categories', {}, {
        projectId: project.id,
        sessionId: sessionIdOf(req) ?? 'agent-hooks',
      });
      if (result.success) {
        categories = ((result.result as { categories?: typeof categories })?.categories ?? []);
      }
    } catch (error) {
      logger.warn('Agent hook session-start: category listing failed', {
        projectId: project.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const lines = [
      `Intelligent Context is tracking this workspace as project "${project.name}" (id ${project.id}).`,
    ];
    if (categories.length > 0) {
      const ranked = [...categories]
        .sort((a, b) => (b.summaryCount + b.unsummarizedChunkCount) - (a.summaryCount + a.unsummarizedChunkCount))
        .slice(0, 25)
        .map((c) => `${c.category} (${c.summaryCount + c.unsummarizedChunkCount})`);
      lines.push(`Stored knowledge areas: ${ranked.join(', ')}.`);
      lines.push('Relevant knowledge is attached to each prompt automatically; the intelligent-context MCP tools can search it further.');
    } else {
      lines.push('No knowledge has been stored for this project yet, so durable facts recorded with record_learning will seed it.');
    }

    res.json({
      project,
      categoryCount: categories.length,
      context: truncateToChars(lines.join('\n'), clampMaxChars((req.body as Record<string, unknown>)?.maxChars)),
    });
  });

  // ── Per-prompt context injection ──────────────────────────────────────────
  router.post('/context', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prompt = str(body.prompt).trim();
    if (!prompt) {
      res.json({ project: null, context: '', candidateCount: 0 });
      return;
    }

    const project = await resolveHookProject(req);
    if (!project) {
      res.json({ project: null, context: '', candidateCount: 0 });
      return;
    }

    const requestId = newRequestId('hook-context');
    const sessionId = sessionIdOf(req);
    const maxChars = clampMaxChars(body.maxChars);

    try {
      const { candidates, method, latencyMs } = await selectContext(
        project.id,
        [{ role: 'user', content: prompt }],
        str(body.model) || 'claude-code',
        requestId,
        req.userId,
        sessionId,
      );
      const block = candidates.length > 0 ? assembleContextMessage(candidates, project.name) : null;
      const context = block ? truncateToChars(block, maxChars) : '';

      logger.info('Agent hook context selected', {
        projectId: project.id,
        method,
        latencyMs,
        candidates: candidates.length,
        chars: context.length,
        requestId,
      });

      res.json({
        project,
        method,
        candidateCount: candidates.length,
        estimatedTokens: context ? estimateTokens(context) : 0,
        context,
      });
    } catch (error) {
      logger.warn('Agent hook context selection failed', {
        projectId: project.id,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      res.json({ project, context: '', candidateCount: 0, error: 'context_selection_failed' });
    }
  });

  // ── Learning extraction from a finished turn ──────────────────────────────
  router.post('/extract', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const messages = sanitizeTranscript(body.messages);

    // Split off the final assistant message as "the response"; the rest is context.
    const lastAssistantIndex = messages.map((m) => m.role).lastIndexOf('assistant');
    if (lastAssistantIndex < 0) {
      res.json({ accepted: false, reason: 'no_assistant_message' });
      return;
    }

    const models = getSystemModelConfig();
    const learningModel = models.learning || models.summarizer;
    if (!learningModel) {
      res.json({ accepted: false, reason: 'no_learning_model' });
      return;
    }

    const project = await resolveHookProject(req);
    if (!project) {
      res.json({ accepted: false, reason: 'no_project' });
      return;
    }

    const requestId = newRequestId('hook-extract');
    const sessionId = sessionIdOf(req);
    const responseText = String(messages[lastAssistantIndex]!.content);
    const requestMessages = messages.filter((_, index) => index !== lastAssistantIndex);

    // Extraction calls an LLM and can take a while; the hook must not wait for it.
    res.status(202).json({ accepted: true, project, requestId });

    void performSeparateLearningExtraction({
      learningModel,
      responsePayload: null,
      visibleResponseText: responseText,
      requestMessages,
      projectId: project.id,
      sessionId,
      requestId,
    }).catch((error: unknown) => {
      logger.error('Agent hook extraction failed', {
        projectId: project.id,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });

  return router;
}
