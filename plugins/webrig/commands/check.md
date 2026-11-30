---
description: Run the WEBRIG static checks over the working diff and report new findings first; with --ci, print the runner output and exit code unchanged
argument-hint: "[range] [--ci]"
allowed-tools: Skill, Read, Glob, Grep, Bash
---

Load the `webrig:web-review` skill with the Skill tool and run it in **check** mode.

Arguments: `$ARGUMENTS`

This command never writes a file. A range, when given, sets the base for the diff. With
`--ci` it runs the same runner CI runs and prints its output and exit code unchanged.
