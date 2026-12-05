---
name: on
description: Switches blastradius back on for this session. Use when the user asks to turn blastradius back on.
---

# blastradius on

If your context already holds blastradius's answer for this command (a line
that starts `blastradius /blastradius:on`), give that answer to the user in one
line and stop.

Otherwise run this as the whole command, alone, with nothing before or after
it:

```text
node "${CLAUDE_PLUGIN_ROOT}/hooks/blastradius.js" control on
```

Then give the answer blastradius returns with it to the user in one line.
