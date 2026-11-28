# Intelligent Context — Claude Code plugin

> **This plugin has no functionality on its own.** It connects Claude Code to an
> [Intelligent Context](https://github.com/ichijikuibo/Intelligent-coding-context)
> server, which must be installed and running separately.

The proxy integration needs Claude Code's model traffic to go through Intelligent
Context, which isn't possible when you sign in with a Claude subscription. This
plugin gets the same two behaviours without touching model traffic, so it works
with any Claude Code sign-in:

| Proxy behaviour | How the plugin does it |
| --- | --- |
| Inject learned context into each request | A `UserPromptSubmit` hook asks the server to select knowledge for the prompt and attaches it as context |
| Extract learnings from each response | An async `Stop` hook sends the finished turn to the server, whose learning model records durable facts |
| Project attribution | Hooks and the MCP server send the workspace path. The server matches it to a shared project by the project's **path pattern** (a regex), then root path, then folder name, so colleagues with different checkout paths share one project |

It also bundles the Intelligent Context **MCP server** (search, read and record
knowledge on demand) and a **skill** that tells Claude when to use it.

## Requirements

- A running Intelligent Context server. By default its management API listens on `http://localhost:9090`.
- An API key from the management UI (**My API Keys**).
- A **learning model** (or summarizer model) set in the management UI, which the extraction hook needs.
- **Node.js 18+** on your `PATH`. The hooks are small Node scripts with no dependencies.

## Install

In Claude Code:

```
/plugin marketplace add ichijikuibo/Intelligent-coding-context
/plugin install intelligent-context@intelligent-context
```

When installing, Claude Code asks for:

| Option | Default | Description |
| --- | --- | --- |
| Management URL | `http://localhost:9090` | Base URL of the management API (the port serving `/ui` and `/mcp`), **not** the proxy port. |
| API key | — | Your Intelligent Context API key. Stored in the OS secure store. |
| Inject context | `true` | Attach relevant stored knowledge to each prompt. |
| Extract learnings | `true` | Send each finished turn to the server for learning extraction. |
| Max context characters | `9500` | Upper bound on injected knowledge per prompt (Claude Code caps hook context at 10,000). |

Change them later with `/plugin` → Intelligent Context → configure.

To try it from a checkout without installing, run `claude --plugin-dir ./claude-code-plugin`.

## What it does

| Component | When it runs | What it does |
| --- | --- | --- |
| `SessionStart` hook | Session start, resume, clear, compact | Short orientation: which project this workspace maps to and which knowledge areas exist |
| `UserPromptSubmit` hook | Each prompt (skips short replies and slash commands) | Selects stored knowledge relevant to the prompt and attaches it |
| `Stop` hook (async) | End of each turn | Sends the turn (prompt, tool calls, truncated tool results, reply) for learning extraction. Skips turns that read nothing and said little. |
| `intelligent-context` MCP server | When Claude calls it | `search_project_context`, `search_knowledge`, `record_learning`, `update_chunk`, … |
| `intelligent-context` skill | When Claude is exploring or has learned something | How to use and record knowledge |
| `/intelligent-context:learn` | On demand | Review the session and record what it uncovered |
| `/intelligent-context:status` | On demand | Show the connection and the detected project |

> **Don't combine with the proxy.** If you also point `ANTHROPIC_BASE_URL` at the
> Intelligent Context proxy, context is injected twice. Use the plugin or the
> proxy for Claude Code, not both.

## Matching your workspace to a project

Knowledge is shared across a team, and everyone's checkout lives at a different
path, so projects are matched by pattern rather than by exact folder:

1. An admin sets a **path pattern** on each project in the management UI, for
   example `payments-api` or `[\\/]payments-api([\\/]|$)`. It's a
   case-insensitive regex tested against the workspace path, with both `\` and
   `/` separators.
2. The hooks and MCP server send your workspace path. The server picks the best
   match: path pattern (longest pattern wins), then the same root path ignoring
   slashes and case, then a folder name equal to the project name.
3. If nothing matches, the plugin **does not create a new project**. It uses the
   default project, and Claude can call `list_projects` with its working
   directory to see the ranked candidates and choose one.

Run `/intelligent-context:status` to see which project your workspace maps to.

## Failure behaviour

Every hook fails open. If the server is down, the key is wrong, or a request
times out, the hook exits silently and your session carries on without context.
Errors are logged to `ic-hook.log` in the plugin's data directory
(`~/.claude/plugins/data/intelligent-context*/`).

## Privacy

With **Extract learnings** on, the content of each turn (your prompt, tool calls,
the first 1,500 characters of each tool result, and Claude's reply) is sent to
your Intelligent Context server, which forwards it to the learning model you
configured. Turn the option off to keep turns local; context injection still works.

## Server endpoints used

| Endpoint | Used by |
| --- | --- |
| `POST /api/hooks/session-start` | `SessionStart` hook |
| `POST /api/hooks/context` | `UserPromptSubmit` hook |
| `POST /api/hooks/extract` | `Stop` hook |
| `POST /mcp` | MCP server |

All require `Authorization: Bearer <api key>`.
