#!/usr/bin/env node
/**
 * Intelligent Context hook runner for Claude Code.
 *
 *   node ic-hook.mjs session-start   (SessionStart)
 *   node ic-hook.mjs context         (UserPromptSubmit)
 *   node ic-hook.mjs extract         (Stop, async)
 *
 * Reads the hook event JSON from stdin and talks to the Intelligent Context
 * management API. Zero dependencies (Node 18+ for global fetch).
 *
 * FAIL-OPEN BY DESIGN: a hook must never break or slow down the user's
 * session. Any error (server down, bad config, timeout) results in exit 0
 * with no output; details go to a log file in the plugin data directory.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const PLUGIN_VERSION = '0.1.0';
const USER_AGENT = `intelligent-context-claude-code-plugin/${PLUGIN_VERSION}`;

// Request timeouts are kept under the hook timeouts in hooks.json.
const TIMEOUTS_MS = { 'session-start': 8_000, context: 20_000, extract: 30_000 };

const MAX_TOOL_RESULT_CHARS = 1_500;
const MAX_TOOL_INPUT_CHARS = 300;
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const MIN_PROMPT_CHARS = 12;
const MAX_TURN_MESSAGES = 60;

// ── Configuration ──────────────────────────────────────────────────────────

/** Read plugin options (exported by Claude Code as CLAUDE_PLUGIN_OPTION_<KEY>) with env fallbacks. */
export function readConfig(env = process.env) {
  const opt = (key) => {
    const value = env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`];
    return typeof value === 'string' && value.trim() && !value.includes('${') ? value.trim() : undefined;
  };
  const bool = (value, fallback) => {
    if (value === undefined) return fallback;
    return !/^(false|0|no|off)$/i.test(value);
  };
  const num = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };

  const baseUrl = (opt('management_url') ?? env.IC_MANAGEMENT_URL ?? 'http://localhost:9090').replace(/\/+$/, '');
  return {
    baseUrl,
    apiKey: opt('api_key') ?? env.IC_API_KEY ?? '',
    injectContext: bool(opt('inject_context') ?? env.IC_INJECT_CONTEXT, true),
    extractLearnings: bool(opt('extract_learnings') ?? env.IC_EXTRACT_LEARNINGS, true),
    maxContextChars: num(opt('max_context_chars') ?? env.IC_MAX_CONTEXT_CHARS, 9_500),
  };
}

// ── Logging ────────────────────────────────────────────────────────────────

function log(message, extra) {
  const dir = process.env.CLAUDE_PLUGIN_DATA;
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    const line = `${new Date().toISOString()} ${message}${extra ? ' ' + JSON.stringify(extra) : ''}\n`;
    appendFileSync(join(dir, 'ic-hook.log'), line);
  } catch {
    // Logging is best-effort.
  }
}

// ── Workspace headers ──────────────────────────────────────────────────────

function gitBranch(cwd) {
  try {
    const result = spawnSync('git', ['-C', cwd, 'branch', '--show-current'], {
      encoding: 'utf8',
      timeout: 1_500,
      windowsHide: true,
    });
    return result.status === 0 ? result.stdout.trim() : '';
  } catch {
    return '';
  }
}

/** Headers the server's project detection chain reads (same as the VS Code extension). */
export function workspaceHeaders(event, config, branch) {
  const root = event.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    'X-Project-Root': root,
    'X-IC-Project-Name': basename(root),
  };
  if (branch) headers['X-IC-Branch'] = branch;
  if (event.session_id) headers['X-Session-Id'] = String(event.session_id);
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  return headers;
}

async function post(config, path, event, body, timeoutMs) {
  const root = event.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const response = await fetch(`${config.baseUrl}${path}`, {
    method: 'POST',
    headers: workspaceHeaders(event, config, gitBranch(root)),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`${path} returned HTTP ${response.status}`);
  }
  return response.json();
}

// ── Hook output ────────────────────────────────────────────────────────────

function emitContext(hookEventName, additionalContext) {
  if (!additionalContext) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }));
}

/** Frame injected knowledge as reference facts, not instructions. */
export function frameContext(context, maxChars) {
  const header =
    'Intelligent Context: stored knowledge about this project that matches the prompt, ' +
    'learned from its source in earlier sessions. Source files are authoritative where they differ.\n\n';
  const text = header + context.trim();
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

// ── Transcript parsing (for extraction) ────────────────────────────────────

function blockText(block) {
  if (typeof block === 'string') return block;
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'text') return String(block.text ?? '');
  return '';
}

function toolResultText(block) {
  const content = block.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(blockText).filter(Boolean).join('\n');
  return '';
}

function summarizeToolUse(block) {
  let input = '';
  try {
    input = JSON.stringify(block.input ?? {});
  } catch {
    input = '';
  }
  if (input.length > MAX_TOOL_INPUT_CHARS) input = input.slice(0, MAX_TOOL_INPUT_CHARS) + '…';
  return `[tool call ${block.name ?? 'unknown'}] ${input}`;
}

/** True for a transcript entry that is a prompt the user typed (not a tool result or meta entry). */
function isUserPrompt(entry) {
  if (entry.type !== 'user' || entry.isMeta || entry.isSidechain) return false;
  const content = entry.message?.content;
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((b) => b?.type === 'text') && !content.some((b) => b?.type === 'tool_result');
}

/**
 * Turn the last turn of a Claude Code JSONL transcript into chat messages:
 * the user's prompt, assistant text and tool calls, and truncated tool results
 * (the file contents the model read are what learnings come from).
 */
export function parseLastTurn(jsonl) {
  const entries = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if ((entry.type === 'user' || entry.type === 'assistant') && entry.message && !entry.isSidechain) {
        entries.push(entry);
      }
    } catch {
      // Skip partial or foreign lines.
    }
  }

  let start = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isUserPrompt(entries[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return { messages: [], toolResultCount: 0 };

  const messages = [];
  let toolResultCount = 0;
  const push = (role, text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content += '\n\n' + trimmed;
    else messages.push({ role, content: trimmed });
  };

  for (const entry of entries.slice(start)) {
    const content = entry.message.content;
    if (entry.type === 'user') {
      if (entry.isMeta) continue;
      if (typeof content === 'string') {
        push('user', content);
        continue;
      }
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === 'tool_result') {
          let text = toolResultText(block);
          if (!text) continue;
          toolResultCount++;
          if (text.length > MAX_TOOL_RESULT_CHARS) text = text.slice(0, MAX_TOOL_RESULT_CHARS) + '\n…(truncated)';
          push('user', `[tool result]\n${text}`);
        } else {
          push('user', blockText(block));
        }
      }
    } else {
      const parts = [];
      for (const block of Array.isArray(content) ? content : [content]) {
        if (block?.type === 'tool_use') parts.push(summarizeToolUse(block));
        else parts.push(blockText(block));
      }
      push('assistant', parts.filter(Boolean).join('\n'));
    }
  }

  // Long agentic turns: keep the prompt (it states the task) plus the most recent work.
  const capped = messages.length > MAX_TURN_MESSAGES
    ? [messages[0], ...messages.slice(-(MAX_TURN_MESSAGES - 1))]
    : messages;
  return { messages: capped, toolResultCount };
}

function readTranscriptTail(path) {
  const size = statSync(path).size;
  const text = readFileSync(path, 'utf8');
  return size > MAX_TRANSCRIPT_BYTES ? text.slice(-MAX_TRANSCRIPT_BYTES) : text;
}

// ── Commands ───────────────────────────────────────────────────────────────

async function runSessionStart(event, config) {
  if (!config.injectContext) return;
  const result = await post(config, '/api/hooks/session-start', event, {
    sessionId: event.session_id,
    source: event.source,
    maxChars: config.maxContextChars,
  }, TIMEOUTS_MS['session-start']);
  emitContext('SessionStart', typeof result?.context === 'string' ? result.context : '');
}

async function runContext(event, config) {
  if (!config.injectContext) return;
  const prompt = typeof event.prompt === 'string' ? event.prompt.trim() : '';
  // Short replies ("yes", "go on") and slash commands carry no retrievable intent.
  if (prompt.length < MIN_PROMPT_CHARS || prompt.startsWith('/')) return;

  const result = await post(config, '/api/hooks/context', event, {
    prompt,
    sessionId: event.session_id,
    maxChars: config.maxContextChars,
  }, TIMEOUTS_MS.context);
  const context = typeof result?.context === 'string' ? result.context : '';
  if (context.trim()) emitContext('UserPromptSubmit', frameContext(context, config.maxContextChars));
  log('context', { candidates: result?.candidateCount ?? 0, chars: context.length });
}

async function runExtract(event, config) {
  if (!config.extractLearnings || event.stop_hook_active) return;

  let messages = [];
  let toolResultCount = 0;
  if (event.transcript_path) {
    try {
      ({ messages, toolResultCount } = parseLastTurn(readTranscriptTail(event.transcript_path)));
    } catch (error) {
      log('transcript read failed', { error: String(error) });
    }
  }

  const last = typeof event.last_assistant_message === 'string' ? event.last_assistant_message.trim() : '';
  if (last && messages[messages.length - 1]?.role !== 'assistant') {
    messages.push({ role: 'assistant', content: last });
  }
  if (!messages.some((m) => m.role === 'assistant')) return;

  // A turn that read nothing and said little rarely holds durable project facts.
  const assistantChars = messages.filter((m) => m.role === 'assistant').reduce((n, m) => n + m.content.length, 0);
  if (toolResultCount === 0 && assistantChars < 400) return;

  const result = await post(config, '/api/hooks/extract', event, {
    sessionId: event.session_id,
    messages,
  }, TIMEOUTS_MS.extract);
  log('extract', { accepted: result?.accepted ?? false, reason: result?.reason, messages: messages.length });
}

const COMMANDS = { 'session-start': runSessionStart, context: runContext, extract: runExtract };

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

async function main() {
  const command = process.argv[2];
  const handler = COMMANDS[command];
  if (!handler) {
    log('unknown command', { command });
    return;
  }
  try {
    const event = await readStdin();
    await handler(event, readConfig());
  } catch (error) {
    log(`${command} failed`, { error: error instanceof Error ? error.message : String(error) });
  }
}

// Run only when executed directly, so tests can import the helpers.
const invokedPath = process.argv[1] ? process.argv[1].replace(/\\/g, '/') : '';
if (invokedPath && import.meta.url.endsWith(invokedPath.split('/').slice(-2).join('/'))) {
  main().finally(() => process.exit(0));
}
