---- MODULE ReviewQueue ----
\* One pull request going through the review queue in core/queue.ts.
EXTENDS Naturals

CONSTANTS Commits, MaxTries, ManualReviews, Restarts, RecordReviewed

VARIABLES head, hooks, queue, run, worker, recorded, failed, reviewed, manualLeft, restartsLeft

vars == <<head, hooks, queue, run, worker, recorded, failed, reviewed, manualLeft, restartsLeft>>

None == 0
Idle == [pc |-> "idle", want |-> None, joined |-> FALSE, again |-> FALSE]
Exhausted(c) == failed.commit = c /\ failed.tries = MaxTries

TypeOK ==
  /\ head \in 1..Commits
  /\ hooks \subseteq 1..Commits
  /\ queue \in 0..Commits
  /\ run \in 0..Commits
  /\ worker \in [pc: {"idle", "start", "wait"}, want: 0..Commits, joined: BOOLEAN, again: BOOLEAN]
  /\ recorded \in 0..Commits
  /\ failed \in [commit: 0..Commits, tries: 0..MaxTries]
  /\ reviewed \subseteq 1..Commits

Init ==
  /\ head = 1
  /\ hooks = {1}
  /\ queue = None
  /\ run = None
  /\ worker = Idle
  /\ recorded = None
  /\ failed = [commit |-> None, tries |-> 0]
  /\ reviewed = {}
  /\ manualLeft = ManualReviews
  /\ restartsLeft = Restarts

Push ==
  /\ head < Commits
  /\ head' = head + 1
  /\ hooks' = hooks \cup {head + 1}
  /\ UNCHANGED <<queue, run, worker, recorded, failed, reviewed, manualLeft, restartsLeft>>

DeliverWebhook ==
  /\ \E c \in hooks: hooks' = hooks \ {c} /\ queue' = c
  /\ UNCHANGED <<head, run, worker, recorded, failed, reviewed, manualLeft, restartsLeft>>

LoseWebhook ==
  /\ \E c \in hooks: hooks' = hooks \ {c}
  /\ UNCHANGED <<head, queue, run, worker, recorded, failed, reviewed, manualLeft, restartsLeft>>

Poll ==
  /\ queue # head
  /\ queue' = head
  /\ UNCHANGED <<head, hooks, run, worker, recorded, failed, reviewed, manualLeft, restartsLeft>>

StartManualReview ==
  /\ run = None
  /\ manualLeft > 0
  /\ run' = head
  /\ manualLeft' = manualLeft - 1
  /\ UNCHANGED <<head, hooks, queue, worker, recorded, failed, reviewed, restartsLeft>>

TakeFromQueue ==
  /\ worker.pc = "idle"
  /\ queue # None
  /\ queue' = None
  /\ worker' = IF recorded = queue \/ Exhausted(queue) THEN Idle ELSE [Idle EXCEPT !.pc = "start", !.want = queue]
  /\ UNCHANGED <<head, hooks, run, recorded, failed, reviewed, manualLeft, restartsLeft>>

StartOrJoin ==
  /\ worker.pc = "start"
  /\ worker' = [worker EXCEPT !.pc = "wait", !.joined = (run # None)]
  /\ run' = IF run = None THEN head ELSE run
  /\ UNCHANGED <<head, hooks, queue, recorded, failed, reviewed, manualLeft, restartsLeft>>

ReviewSucceeds ==
  /\ run # None
  /\ run' = None
  /\ reviewed' = reviewed \cup {run}
  /\ IF worker.pc # "wait"
     THEN UNCHANGED <<worker, recorded, failed>>
     ELSE IF RecordReviewed /\ worker.joined /\ ~worker.again /\ run # worker.want
     THEN /\ worker' = [worker EXCEPT !.pc = "start", !.again = TRUE]
          /\ UNCHANGED <<recorded, failed>>
     ELSE /\ worker' = Idle
          /\ recorded' = IF RecordReviewed THEN run ELSE worker.want
          /\ failed' = [commit |-> None, tries |-> 0]
  /\ UNCHANGED <<head, hooks, queue, manualLeft, restartsLeft>>

ReviewFails ==
  /\ run # None
  /\ run' = None
  /\ IF worker.pc # "wait"
     THEN UNCHANGED <<worker, failed>>
     ELSE /\ worker' = Idle
          /\ failed' = [commit |-> worker.want, tries |-> IF failed.commit = worker.want THEN failed.tries + 1 ELSE 1]
  /\ UNCHANGED <<head, hooks, queue, recorded, reviewed, manualLeft, restartsLeft>>

Restart ==
  /\ restartsLeft > 0
  /\ restartsLeft' = restartsLeft - 1
  /\ queue' = None
  /\ run' = None
  /\ worker' = Idle
  /\ UNCHANGED <<head, hooks, recorded, failed, reviewed, manualLeft>>

ReviewEnds == ReviewSucceeds \/ ReviewFails

Next ==
  \/ Push \/ DeliverWebhook \/ LoseWebhook \/ Poll \/ StartManualReview
  \/ TakeFromQueue \/ StartOrJoin \/ ReviewEnds \/ Restart

Spec == Init /\ [][Next]_vars /\ WF_vars(Poll) /\ WF_vars(TakeFromQueue) /\ WF_vars(StartOrJoin) /\ WF_vars(ReviewEnds)

RecordedWasReviewed == recorded # None => recorded \in reviewed
HeadNotSkipped == recorded = head => head \in reviewed
HeadIsSettled == <>[](recorded = head \/ Exhausted(head))
====
