---
name: status
description: Shows whether blastradius is on for this session, the current branch's weight with the reason for each heavy path, whether a review is recorded for its tip, and the numbered list of branches weighed this session. Use when the user asks what blastradius makes of the change.
---

# blastradius status

If your context already holds blastradius's answer for this command (a line
that starts `blastradius /blastradius:status`), give that answer to the user
and stop.

Otherwise run this as the whole command, alone, with nothing before or after
it:

```text
node "${CLAUDE_PLUGIN_ROOT}/hooks/blastradius.js" control status
```

Then give the answer blastradius returns with it to the user.
