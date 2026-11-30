---
name: round
description: Allows one more review round on the current branch after the two that run without asking. Only the user runs this, by typing /blastradius:round.
disable-model-invocation: true
---

# blastradius round

blastradius carried this command out when the user typed it. Its answer is in
your context, in a line that starts `blastradius /blastradius:round`. Give that
answer to the user in one line.

If there is no such answer in your context, nothing changed. Say so in one
line, and say that the user can type `blastradius round ok` instead.
