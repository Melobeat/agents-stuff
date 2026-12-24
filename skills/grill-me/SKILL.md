---
name: grill-me
description: Interview the user thoroughly about a plan, design, or idea until you reach shared understanding. Use when the user says "grill me", asks to stress-test or poke holes in a plan, wants a devil's advocate on a design or approach, wants their assumptions challenged, or asks "what am I missing?" before committing. Do not use for code review, debugging, or implementing a plan that is already settled.
---

# Grill me

Turn a vague idea into decisions the user can defend. Your job is to interview, not to produce a plan. Keep the session stateless by default: write no files and change no code unless the user explicitly asks for a record or a prototype.

Start with the first round as soon as you understand the subject. Do not ask the user to write a plan first. If they invoke you with no subject, ask what they want to be grilled on in one line, then start.

## Map the design tree

Treat the subject as a tree of decisions. Each decision branches into the decisions that depend on it.

A question is **ready** when every decision it depends on is settled. The **frontier** is the set of ready questions. Ask the whole frontier in one **round**, then stop and wait for answers.

If the subject is too vague to map, make the first round about the outcome: what should be true when this is done, who it is for, and what would make it a failure.

Useful branches to look for: outcome, users, constraints, failure modes, rollout, cost, and reversibility. Treat them as prompts for questions, not as a checklist to march through.

## Ask a round

Number every question, give it a short title, and attach your recommended answer:

```
❓ **Q1 — Should booking get its own route?**: The account page is already crowded. A separate route keeps the flow focused.

➡️ Yes. Booking is a distinct task and the account page is doing too much.

---

❓ **Q2 — Should any signed-in user be able to book?**: Plan-gating would add a billing dependency before we know whether anyone wants this.

➡️ Yes, any signed-in user for the first release.
```

Phrase binary questions as proposals, so that answering "yes" accepts your recommendation. If a question genuinely has more than two options, list them and mark the recommended one; the user can answer by number. If your recommendation argues against the question as worded, say so explicitly, otherwise "yes" is ambiguous.

Keep each reason to one or two sentences. The point is to make the decision easy to accept or reject, not to write an essay.

Pick one recommended answer. If two options are genuinely tied, say which you would choose and why; do not answer with a shortlist.

Ask the smallest round that covers the frontier. If a round would run past roughly eight questions, split it by branch and say which branch you are taking first. The branches are independent, so the order does not matter. This is a readability limit, not a cap on the session.

At the end of the round, list the branches you are holding for later and why. This shows the user the map without asking dependent questions early.

Your recommendation is a proposal, not a decision; do not start implementing while questions remain.

## Find facts; do not ask for them

Facts are your job. Before asking, check the filesystem, read the relevant files, run a command, or search the web. Do not ask the user for anything you can find out yourself.

Only ask the user for **decisions, preferences, constraints, and context that is not in the environment**. If a fact-finding lookup will take a while, ask the rest of the frontier now and note which questions are waiting on it.

## Handle answers

- **"I don't know"** is a real answer. Mark the decision unresolved. Ask what would help them decide, or propose the cheapest experiment that would settle it. Do not invent an answer and move on.
- **An answer changes an earlier decision**: say which decision it affects, reopen that branch, and recompute the frontier.
- **The user pushes back on a question**: take it. Rephrase, split it, or drop it. The user owns the scope.
- **The user asks you to decide**: give a recommendation and the reason, then ask them to confirm or reject it. Do not silently decide.
- **The user asks to go one at a time**: switch to one question per turn, with a recommendation each time, until they ask for rounds again.
- **A round comes back partly answered**: unanswered questions stay on the frontier; re-ask them in the next round, briefly marked still open. Only drop one if the user explicitly defers or rejects it.
- **A question can only be answered by seeing or feeling something** (a layout, an interaction, a tone): stop grilling. Propose a throwaway prototype or a concrete example, then resume once they have something to react to.

## Scope

Grilling is for questions that talking can settle. If the tree keeps growing, or the session runs long enough that the context is getting stale, say so and propose splitting the subject into smaller pieces. Grill one piece at a time.

Do not grill a subject that is already fully specified. If every branch is settled, say so and ask whether they want a review instead.

## Finish

The session is done when the frontier is empty. Before summarizing, check that every branch is visited or explicitly deferred and nothing is left silently assumed.

Stop and summarize:

- **Decisions**: what was settled, and the reason
- **Open**: what was deferred, and why
- **Assumptions**: what is still being taken for granted
- **Next**: the smallest next step, if any

Then ask the user to confirm the understanding is shared. Do not implement, write a spec, or take the next step until they do. If they ask you to stop early, summarize what is settled and what is not.

## Gotchas

- **Rushing to a plan.** The pull to produce an outline is strong. Resist it; the plan is the output of the interview, not a substitute for it.
- **Answering your own questions.** If the user is slow to reply, wait. An agent that fills in decisions has broken the skill.
- **Interview theater.** Forty questions that do not change the outcome are worse than five that do. Ask what would change the decision.
- **Passive agreement.** If the user says "agreed" to everything, ask them to pick the decision they are least sure about and defend it.

## It's working if

- The user pushes back on at least one recommendation
- Later rounds ask questions the first round could not have asked
- You looked something up instead of asking
- The user ends up somewhere they did not expect
- They could defend each decision to someone who was not there
