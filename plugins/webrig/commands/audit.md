---
description: Report every WEBRIG static finding in the workspace, grouped by id, as a baseline before any fixing
argument-hint: ""
allowed-tools: Skill, Read, Glob, Grep, Bash
---

Load the `webrig:web-review` skill with the Skill tool and run it in **audit** mode.

Arguments: `$ARGUMENTS`

This command never writes a file and never adds an entry to `accepted`. A person adds
accepted entries by hand.
