---
name: status
description: Show whether Intelligent Context is connected and which project this workspace maps to. Use when the user asks about the Intelligent Context connection or project.
disable-model-invocation: true
---

# Intelligent Context status

Check the connection to the Intelligent Context server and report it to the user.

1. Call the `list_projects` tool on the `intelligent-context` MCP server, with the current working directory as `workspacePath`.
   - If the tool is missing or the call fails, say that the server is unreachable or the API key is wrong. Tell the user to check that the server is running, and to set the management URL and API key with `/plugin` (the Intelligent Context plugin's configuration).
2. Report how this workspace maps to a project:
   - `currentWorkspaceProjectId` set: the server matched it automatically. Give the project's name, id, and the `reasons` from `matches` (for example `path-pattern`).
   - Only `suggestedProjectId` set: a likely match exists but the hooks will not pick it up. Name it and its reasons.
   - Neither: no project matches. Knowledge goes to the default project until an admin sets a `pathPattern` for the right project in the management UI (Projects → path pattern) that matches this folder.
3. Call `list_categories` for that project and report the number of knowledge areas and the five largest.
4. Keep the report to a few lines.
