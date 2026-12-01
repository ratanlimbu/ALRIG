---
description: Set up WEBRIG in this workspace - detect repos, tiers and commands, ask for what only a person knows, and write .claude/webrig.json on your yes
argument-hint: ""
allowed-tools: Skill, Read, Glob, Grep, Bash, Write, Edit, AskUserQuestion
---

Load the `webrig:web-profile` skill with the Skill tool and run it in **scan** mode.

Arguments: `$ARGUMENTS`

Two rules apply to this command and are not negotiable:

- The only file you may write is `.claude/webrig.json`, and only after an explicit yes to the
  full JSON shown. Write no settings file, no `CLAUDE.md` and nothing else.
- If `.claude/webrig.json` already exists, show the difference against it and ask before
  writing.
