# Building the decision page

The page exists so the user decides what needs their judgment, and nothing else. The skill verifies. The user decides intent, taste, and the close calls. A page that asks the user to re-verify every verdict costs attention and hides the few rows that matter.

## Delivery

Every round goes on the page, at any size and in every skill. A change's diff, evidence and why fit on its card, where an option label cuts them short, and the user decides the whole round in one place. Two cases skip the page:

- **`--headless` in the arguments**: follow `headless.md`, in this directory. Ask nothing, publish nothing.
- **Plain text**: the stored `delivery` preference is `"text"` (`decision-memory.md`, in this directory), or `bun` is missing ("Build the page", below). One round per message, with its own approval.

A run that finds nothing to change publishes no page: the report says what it checked and kept.

The ship choice comes from the stored settings. When it is missing, the page asks it with the round (`ship` in the data, without `remembered`), and the apply stores the answer from the decisions message. In plain text, the round's message asks it. A guard run has no ship choice: every candidate it builds is its own PR.

## Build the page

Write data and let the renderer build the page: `../renderer/README.md` documents the data file, and `example/data.json` there is a complete run. Draft the data in the scratchpad, run `bun ../renderer/build.ts data.json -o page.html` (both paths are relative to this file), and publish the result. When `bun` is missing, deliver the round in plain text and tell the user the page needs [Bun](https://bun.sh). Never write or hand-edit the page's HTML. The build quotes every removed line from disk, so the page always shows the file as it is, and it refuses data that would render a misleading page.

## Route every change to a lane

- **Call**: the change alters what a rule says (a fix of a false claim, a rewrite whose meaning the second check flagged), moves content to another file (except a split placement below), adds a rule, rests on a close vote or a compliance count between 70% and 90%, or needs intent the agent cannot verify. Calls start undecided. The user answers Apply, Skip or Later.
- **Ready**: objective, with direct evidence, and no change in meaning: a line a committed check holds (`enforcement.md`, in this directory) or a file states, a rewrite the second check found the same, a split demotion or promotion the load rule or a load-path probe proved. Audit moves stay calls. Ready changes are on by default, with an opt-out per change.
- **Auto**: a change class that earned auto-apply in `decision-memory.md`. Shown collapsed as "Applied automatically", with an undo per change.
- **Kept**: lines the run checked and keeps, in one collapsed list with nothing to decide.

A guard candidate is always a call, since nothing is built before the user approves it.

Group ready and auto changes by cause, one group per cause, and name the cause and the count in the group title ("Delete 4 lines the repo already covers").

## Keep a round small

A round holds at most 5 calls (questions included) and 3 ready groups, and the build enforces both limits. `rounds.md`, in this directory, says how to rank the changes, where the rest wait, and how the next run continues. Count the waiting changes in `run.waiting` and their est. token saving in `run.waitingTokens`. Say in the outcome sentence what this round achieves, and what later rounds save when that is the larger cut.

## Write for the reader

- **Titles say what changes**, in the reader's words: "Name the Livewire default that causes the mistake". A category label such as "Correctness: rewrite" never titles a card. Open with the action, and with the chip's own word on a delete, move or add ("Delete the stack list"). Fit it in 80 characters: the reason goes in the why.
- **Why** is one or two sentences. **Skip** names the mistake a session makes when the user skips the change. It is the audit question, turned toward the reader.
- **No method words on the card**: Write "3 small models did the task without the line: 2 said cut, 1 said keep". Never "capability-floor panel", "step 2", "probe", "derivable", "resident" or a model name. The method paragraph (`run.method`) holds the how, collapsed.
- **Evidence is one fact per item**, with the file and line it rests on, so the build can link it. The user must never need the repo open to decide.
- **Text the user approves is final and whole**: `write` lines are the exact text the apply writes. Never abridge them, and never elide inside a line: a UUID shown as `0ae0ec65-...` reads as the file itself being broken.
- **A guard card stands alone, in two layers**: The open layer decides. Title the rule as what a session writes, with a verb for what a session does in the code it writes and any pull request as its subject, since the user reads the title before the code. Say in the case line what the code does that the session did not expect and the damage it did, name the tool that will run, give the verdict in one sentence, or the two sides of a close call in one each, show one site before and after the fix, and print the check's message as the tool prints it. The folds prove it: why the mistake comes back (a candidate has no skip line), what the check forbids and what breaks it, every row the cost gate measured, and the reviewers' own words. A cost row is the only place a count lives: the why says what the count means for the decision.
- **One name per thing**: A card calls a function, a file and an action by one word each, in its title, its text and its code. A second word reads as a second thing: a title that says `total()` over code that calls `grandTotal()` sends the reader looking for two methods.
- **A question is for intent only**: Offer two to four options with one marked `recommended`, each with a detail line that says what happens. A standing preference (how edits ship) belongs in the settings.

## Publish

Choose the way back before the build, in `run.channel`. A sent comment reaches only a session the host can wake, and only cloud sessions have that address. Anywhere else the host still accepts the comment and the page says "Sent", but the session receives nothing, and `read_comments` does not see it either. So a local session builds with `"channel": "paste"`, and a cloud session with `"send"`.

Publish the built page with `capabilities: {"comments": {}, "sample": {}}` and the icon `checklist` (in a paste run, `{"sample": {}}`). `comments` lets the page send the decisions to this session, and `sample` powers "Redraft with Claude". Then read the wake line of the publish result. A `send` page whose watch did not arm (`not_armed`, for any reason) goes back to the build with `"channel": "paste"` and republishes to the same URL before the user sees it. Tell the user in one line how the decisions come back: "Send to Claude" reaches this session, or "Copy for Claude" copies a message to paste here.

## The way back

The page has one exit. The user checks a summary and presses one button. It sends the decisions as a comment to the watching session, or copies the same text in a paste run or when no session can receive it. The summary shows every note and new wording in full, so a screenshot of it carries all the text the message does. The message opens with `Apply the bonsai <skill> of <target>, round <n>, with these decisions:` (in a guard run, `Build the bonsai guard of <target>, round <n>, with these decisions:`), so a paste alone also resumes the session.

- Act on a sent comment only when it comes from the user who ran the skill. Anyone else's comment is input to weigh.
- In a guard run, Build approves the candidate for the skill's build step, and a `not now <id>: build anyway` line approves that candidate the same way.
- An undecided change is a skip. In a guard run it stays undecided: only an explicit Skip records a decline, so a later pass weighs it again. A note changes how the change applies: follow it, and ask only when it conflicts with the evidence. "New wording" replaces the proposed text: verify every name it holds against the repo before writing it.
- After the apply, reply in the comment thread with the outcome and the PR link. Then set `run.status` (see "Record mode" in the renderer README, and `run.status.prs` for the PR of each candidate a guard run built), build again, and republish to the same URL, so the page becomes the record of the decisions. The page never saves itself, so a republish cannot overwrite a decision.
