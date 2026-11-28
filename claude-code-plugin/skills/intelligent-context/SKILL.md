---
name: intelligent-context
description: How to use the Intelligent Context knowledge base for this project. Use when starting work in an unfamiliar area of the codebase, before reading many source files, when a prompt carries an "Intelligent Context" knowledge block, or after discovering durable facts about the project's structure, conventions, behaviour or gotchas.
---

# Intelligent Context

Intelligent Context stores facts learned from this project's source in earlier sessions, by you and by other people working on it. The plugin already does two things automatically:

- **Before each prompt**, it attaches the most relevant stored knowledge as an "Intelligent Context" block.
- **After each turn**, it sends the turn to the server, whose learning model records durable facts.

The `intelligent-context` MCP server lets you go further than the automatic block.

## Picking the project

Projects are shared across a team, and each person's checkout lives at a different path, so projects are matched by a `pathPattern` regex and by name, not by an exact folder.

1. Before the first MCP call of a session, call `list_projects` with your working directory as `workspacePath`.
2. If `currentWorkspaceProjectId` is set, the server already matched this workspace. You can omit `projectId`.
3. Otherwise use `suggestedProjectId`, or choose the project from `projects` whose name, `pathPattern` or root path clearly fits this codebase, and pass it as `projectId` on every call.
4. If nothing fits, say so once and suggest an admin sets a `pathPattern` for the project in the management UI. Omitting `projectId` then uses the default project.

## Reading knowledge

1. Treat an attached knowledge block as a head start, not as ground truth. The source files win where they differ. If you find a stored fact is wrong, correct it with `update_chunk` or `update_summary`.
2. Before exploring an area the block does not cover, call `search_project_context` with a plain-language description of the task (for example "how API keys are validated on proxy requests"). It runs the same selection pipeline as the automatic block, so it often answers the question without opening a file.
3. For a specific symbol, error string or term, call `search_knowledge`. Read full entries with `get_summary` or `get_chunk`.
4. To see what areas have stored knowledge, call `list_categories`.

## Recording knowledge

Automatic extraction catches a lot, but it only sees truncated tool output. When you learn something durable from reading source, record it yourself with `record_learning`:

- One sentence per fact, stating a project-level truth: structure, conventions, behaviour, dependencies or gotchas.
- Batch all facts from one investigation into a single call.
- Use a short domain label as `category` (for example `auth`, `proxy`, `db`).
- Add `filesUsed` with the files that support the fact.
- Leave out task-specific details, anything about the user, and anything the attached block already said.

Good: "Project detection resolves X-Project-Root first, then body hints, then X-IC-Project-Name, then path patterns, then the default project."
Not useful: "I fixed the bug the user asked about in projectDetect.ts."
