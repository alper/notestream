---
title: jj workflow cheat sheet
created: 2026-09-30T14:20:00+02:00
modified: 2026-10-11T11:05:00+02:00
tags: [programming, tools, vcs]
---

Colocated with git, so the rest of the team never notices.

```sh
jj new main            # start a change on top of main
jj describe -m "..."   # set the message any time
jj squash              # fold working copy into parent
jj rebase -d main      # move the stack
jj git push -c @-      # push, auto-creating a bookmark
```

The working copy *is* a commit. No staging area, no stash. Conflicts are recorded in the commit instead of blocking the operation, which makes big rebases far less scary.
