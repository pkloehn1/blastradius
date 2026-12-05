---
name: review-ok
description: Counts the current branch tip as reviewed without a review, so its pull or merge request can be created. Only the user runs this, by typing /blastradius:review-ok.
disable-model-invocation: true
---

# blastradius review-ok

blastradius carried this command out when the user typed it. Its answer is in
your context, in a line that starts `blastradius /blastradius:review-ok`. Give
that answer to the user in one line. It covers this tip only: a new commit
needs a review again.

If there is no such answer in your context, nothing changed. Say so in one
line, and say that the user can type `blastradius review ok` instead.
