---
name: remember
description: Use when a session produced something worth keeping — a decision and why it was taken, an assumption that turned out wrong, an environment fact learned the hard way, a preference the user stated — when the user says "remember this", "save that", "note that down", "add to memory", or when a session is wrapping up ("that's all for today", "let's stop here"). Also use when something already recorded is now wrong or out of date, when the user asks to review, audit or clean up their facts or says their memory is stale, and at the start of any session whose injected facts end with "N more facts in lontar; call recall_facts to see them", even when the first message is about something else, since that line means the store needs a review. Load it before any remember_fact, remember_note or revise_fact call, including a call only written out or proposed, and before choosing between corrected and ended.
---

lontar keeps two kinds of memory: **facts**, short claims about what is true now, and **notes**, longer records of what happened and why. This skill writes both, in one of two modes.

**Two modes.**

- **Capture** is the default. It runs when the user asks you to remember something, when a decision is made, when something recorded turns out wrong or out of date, and when the session is wrapping up. Capture records what this session produced, and only that: it never starts a review of unrelated facts.
- **Review** runs when the user asks to review, audit or clean up their facts, or says their memory is stale. When the facts recalled at session start end with a line such as "14 more facts in lontar; call recall_facts to see them" (or "14+ more facts", when recall itself hit its cap), the store has grown past what a session can see: answer what the user asked, offer a review in one line, and start it only when the user says yes.
- Session end selects capture, never review.

**Where each thing goes.**

| Kind of content                                                                                         | Home                                    |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| How to work: rules, conventions, how the user wants you to behave, gotchas phrased as instructions      | Not lontar: the client's home for rules |
| What is true now and will change: status, standing decisions, preferences about the user's world, setup | A lontar fact (`remember_fact`)         |
| What happened and why: episodes, long reasoning, recipes, measurements                                  | A lontar note (`remember_note`)         |

A preference about how you should work ("show me options one at a time", "answer me in English") is a rule. A preference about the user's own world ("prefers pnpm over npm") is a fact with subject `me`.

What differs by client:

| Rule                             | Claude Code                                                                                              | claude.ai                                                                                                 | Other agents (Hermes and the like)                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Where a rule goes                | The project's `CLAUDE.md`, the global `~/.claude/CLAUDE.md` for a rule that holds everywhere, or a skill | You cannot edit the user's preferences: give the user the exact text to paste into them, and save nothing | The agent's own skills, once the user approves the change |
| Session end is a capture trigger | Yes                                                                                                      | No such moment: capture as things happen                                                                  | No such moment: capture as things happen                  |
| Review checks each fact against  | The owning project's documents and code                                                                  | The other facts only, asking the user                                                                     | The other facts only, asking the user                     |

**What may be a fact.**

A fact is a short claim that would change what a session does **before the user has said what they want**: current status, standing decisions, preferences, setup. Anything else (a finished milestone, a record of what happened, reasoning, a recipe) is a note. When a session truly needs to know that a note exists, add a one-line fact pointing at it.

**One status fact per project.** Each project has at most one fact saying where it stands, and where it stands includes whether it is active or paused and what its next step is. When the work moves on, revise that fact with `ended` and the new status as its `replacement`, leaving `at` out when it moved on today and setting it only when it moved on an earlier day (see "Setting `at`"). A milestone does not get a new fact.

**Read before you write.**

Call `recall_facts` first, every time. What you are about to record may already be in your context (Claude Code injects lontar's facts at session start) — and re-recording it produces two rows that both look current, which is exactly the state the store's bi-temporal model exists to prevent. If the claim is already there and still true, do nothing. If it is there and no longer true, you are in `revise_fact` territory, not `remember_fact`.

**Routing.**

| What was learned                                   | Tool            | Constraint                                     |
| -------------------------------------------------- | --------------- | ---------------------------------------------- |
| A short, durable claim                             | `remember_fact` | Must fit 500 characters. Always set `subject`. |
| A long episode, or reasoning worth keeping         | `remember_note` | Body up to 100,000 characters.                 |
| Something already recorded is wrong or out of date | `revise_fact`   | `reason` is mandatory — see below              |

A statement that exceeds 500 characters is not a fact that needs trimming. It is a note that was written in the wrong place: record the note, then record a short fact pointing at it. A `CHECK` violation reaching the user is a bug in this skill, not in the store.

**The `reason` decision is not a formality.**

`revise_fact` requires `corrected` or `ended`, and they are not interchangeable:

- `ended` — the fact _was_ true and the world moved on. Sets `valid_to`. A later `as_of` query covering the earlier period still returns it.
- `corrected` — the fact was _never_ true. Sets `invalidated_at`. An `as_of` query never returns it; an `as_believed` query does, which is how the record of having been wrong is preserved.

Test to apply: _"if someone asked what was true last month, should this fact be in the answer?"_ Yes means `ended`. No means `corrected`.

Choosing wrongly corrupts the audit trail in a way no later edit repairs — a `corrected` fact is retired on the belief axis, which is terminal, and nothing may revise it again. **When you cannot tell which applies, ask. Never guess.**

**Retiring a fact that is still true** — demoted to a note, or merged away into another fact — uses `ended`, dated to the day of the change as "Setting `at`" says. What ends is the claim's place among the current facts; the note or the merged fact carries the content, and an `as_of` query for an earlier time still returns it. `corrected` is only for a claim that was never true.

**Setting `at`.** When the change happened today, leave `at` out: it defaults to now. Set it only when the change happened on an earlier day, and then as a full timestamp on the day of the change (`2026-10-20T12:00:00Z`, not a bare date) that is no earlier than the fact's `since` as `recall_facts` shows it (the session-start line shows only its date). Never write midnight of today for a change made today: a fact recorded earlier today started after that midnight, and `ended` refuses an `at` before the fact's start.

**Always set `subject` on facts.**

`subject` names the project whose documents own the decision: the directory name of that project's main checkout — `lontar`, `my-other-project` — whichever worktree or subdirectory the session runs in. A Claude Code session is usually told this name at startup. A fact about the user that belongs to no project (a preference, an account, a tool used everywhere) takes `me`. Never a topic name such as `tooling`: a topic names no project, so the fact reads as background everywhere.

- **The owner, not the place it was said.** A decision made in one project's session but recorded in another project's documents takes the other project's name.
- **A dependency is its own fact, on the dependent side.** When project A's decision creates work in project B, record a short fact tagged B saying that the work exists. The detail stays with A.
- **In a chat with no project**, a fact about a project still takes that project's name; anything else is `me`.

It is load-bearing because lontar's spaces are coarser than the projects inside them: several projects share one space, every one of their facts reaches every session in that space, and the tags are how the model tells this project's facts from background. They are also the only thing a later subject filter could work from.

Set it on the first write, not later. `revise_fact` cannot change a subject, so retrofitting one is a hand-run database edit across every row of a fact's history; the cost of setting it now is one field.

**Never invent a space.**

No lontar tool takes a `space` parameter. The server decides from the client's folder (in Claude Code, the session's working directory), or uses its default space when the client has none. Do not try to route by space, and do not mention one in a statement as a substitute.

**One claim per fact.**

A statement whose "and" is doing real work is two facts. Two claims in one row cannot be revised independently, so the day half of it becomes false, you must either corrupt the true half or leave the false half standing.

**Work.**

Never save anything about an employer's or client's work from a session that is not in that work's own folder; tell the user instead.

A session is in a work's own folder when it runs in that work's repository or directory. Anywhere else (a personal project, claude.ai, any chat with no folder) the memory reaches every client, so a claim about the user's employer or client is not saved: say that you did not save it, and why. A rule learned at work goes into that work repository's own `CLAUDE.md`; a general lesson goes into a global skill or the global `CLAUDE.md`, without the work's names or code.

**Capture mode.**

1. Read first: call `recall_facts`.
2. Route each item by "Where each thing goes": a rule to its client's home for rules, a current truth to `remember_fact`, everything else to `remember_note`. Check the work rule before any write.
3. **Before any `revise_fact`, find the siblings of the fact you are revising** among the facts you just read, and handle them in the same change:
   - A project's **status** is every fact about where it stands: its state (active, paused), its next step, its current milestone. When the fact you revise is one of these, each other status fact of the same project is a sibling.
   - Any other fact's siblings are only the facts making the same claim.
   - Retire each sibling with the reason that is true of it (`ended` if it was true, `corrected` if it never was), or ask the user whether it still holds. A sibling's own revise leaves `at` out unless that sibling stopped being true on an earlier day; it never copies the main revise's `at`.
   - Fold what still holds of the siblings into the `replacement` of an `ended` revise only. A `corrected` successor inherits the old fact's dates, so under a `corrected` revise leave a sibling that still holds as it is.
   - A revise that leaves a sibling current unexamined has not finished.
4. **At session end** (Claude Code): list what this session produced that is worth keeping, and route each item as above. When nothing is (a typo fix, a routine change that left nothing to remember), reply with one line saying nothing needs keeping, and nothing else: no writes, no remarks about other facts.
5. Capture says nothing about facts unrelated to what it keeps: no proposal and no suggestion of a review. A review starts only as "Two modes" says.

**Review mode.**

1. Read every current fact. Call `recall_facts` with no arguments. When its output carries no "dump-all has been outgrown" warning, it holds every current fact. When it does, the warning lists every subject with its count ("Facts by subject: …"): call `recall_facts` once for each listed subject, with that subject, except `(untagged)`, which no subject recall can reach, and compare the facts each call returns with that subject's listed count.
2. Where you can read the project's files (Claude Code), check each fact against the owning project's documents: the code wins, then the later document. Where you cannot, check the facts against each other and ask the user.
3. Look for: two facts making the same claim; facts that contradict each other; more than one status fact for a project; a fact that is history rather than something a session needs up front; a claim that is no longer true; a topic-style or wrong `subject`.
4. Open with the list of problems found, one line each. Then propose the fix for the first one in words (which fact, which action, which reason and date, any replacement text), ask, and stop. **One proposal per turn. No write call (`remember_*`, `revise_fact`) is made before the user approves that proposal**; reads, such as `recall_facts` or checking the project's files, stay allowed. An approved proposal is carried out exactly as proposed, then the next one is made. A declined proposal is skipped, never written.
5. The actions:
   - **`ended`**: the claim stopped being true or, in a merge or a demotion, stopped being one of the current facts.
   - **`corrected`**: the claim was never true (ask when unsure, as above).
   - **Merge**: when the facts are identical, retire all but one with `ended` and no replacement; otherwise `revise_fact` one of them with `ended` and the combined statement as its `replacement`, and retire each of the others with `ended` and no replacement. The combined fact's `since` is today; `as_of` still finds the originals for earlier dates.
   - **Demote to a note**: `remember_note` with the content, then `revise_fact` on the fact with `ended` and no `at`, since the demotion happens today.
   - **Fix a subject**: `revise_fact` cannot change a subject, so a re-tag is a request to the user to edit the database; tell them which fact and which subject.
6. **Never propose `forget`.** Duplicates and history are retired with `ended`, which keeps them queryable. Deleting stays an explicit request from the user.
