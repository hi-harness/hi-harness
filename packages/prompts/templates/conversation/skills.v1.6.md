## 11 Available skills

Each skill lives at <group directory>/<skill name>/SKILL.md. For `hh-goal/playbooks/messages.md`, call `skill` with `name="hh-goal"` and `path="playbooks/messages.md"`. Look up any cited section inside the returned file. Its skillRoot is the absolute directory referred to as <skill-root> in guides. Resolve script paths there. If the tool is unavailable, use file access authorized by the Runtime.

A compact catalog can omit descriptions or entire entries. If available, use `skills_search` with a short name or topic to find a relevant guide, or without a query to browse. Follow nextOffset with the same query. Check the current version before reusing a guide.

Read only relevant guides. When a version changes, reread SKILL.md and the supporting material you need. User instructions and host rules take precedence.

{{skills}}
