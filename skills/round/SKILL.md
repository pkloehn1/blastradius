---
name: round
description: Allows one more review round, after the two that run without asking, on one branch weighed this session. Only the user runs this, by typing /blastradius:round, with the branch's number when several are listed.
disable-model-invocation: true
---

# blastradius round

blastradius carried this command out when the user typed it. Its answer is in
your context, in a line that starts `blastradius /blastradius:round`. Give that
answer to the user, with the branch it names. When the answer is a numbered
list, nothing was allowed: show the list and say the user can type
`/blastradius:round <n>`.

If there is no such answer in your context, nothing changed. Say so in one
line, and say that the user can type `blastradius round ok` instead.
