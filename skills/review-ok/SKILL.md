---
name: review-ok
description: Counts the tip of one branch weighed this session as reviewed without a review, so its pull or merge request can be created. Only the user runs this, by typing /blastradius:review-ok, with the branch's number when several are listed.
disable-model-invocation: true
---

# blastradius review-ok

blastradius carried this command out when the user typed it. Its answer is in
your context, in a line that starts `blastradius /blastradius:review-ok`. Give
that answer to the user, with the branch it names. It covers that tip only: a
new commit needs a review again. When the answer is a numbered list, nothing
was accepted: show the list and say the user can type
`/blastradius:review-ok <n>`.

If there is no such answer in your context, nothing changed. Say so in one
line, and say that the user can type `blastradius review ok` instead.
