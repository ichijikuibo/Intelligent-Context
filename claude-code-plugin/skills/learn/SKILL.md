---
name: learn
description: Review this session and record the durable project facts it uncovered in Intelligent Context. Use when the user asks to save, record or remember what was learned about the project.
disable-model-invocation: true
---

# Record what this session learned

Review the work done in this conversation and record the durable project knowledge it uncovered, using the `intelligent-context` MCP server.

1. List the facts about the project itself that you learned from reading source, running commands or making changes: structure, conventions, behaviour, dependencies and gotchas that would save someone time in a later session.
2. Drop anything task-specific, anything about the user, and anything already present in an "Intelligent Context" knowledge block you received. If unsure whether a fact is already stored, check with `search_knowledge`.
3. If you found a stored fact that is wrong or stale, fix it with `update_chunk` or `update_summary`.
4. Record the rest in a single `record_learning` call: one sentence per fact, a short `category`, and `filesUsed` where you have them.
5. Tell the user how many facts you recorded and corrected, with a one-line list.

If the user passed text after the command, treat it as the topic to focus on: $ARGUMENTS
