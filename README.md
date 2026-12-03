# aqd-teach-agent

Teach an AI agent a browser task by doing it once. A Next.js app on **Steel Cloud** (free plan works) and the **Flue** agent framework. No VM, no self-hosted browser.

```text
teach ──► compile ──► edit ──► run
you do it     Flue compiler     you fix the      Flue LLM agent follows the
in Steel's    writes plain      instructions     instructions in a fresh Steel
live view     instructions      if needed        browser, asking you when needed
```

Your demo and your voice are *instructions*, not a script to replay. A model reads them and drives a new browser, so it copes with a page that looks a bit different.

## Try it

```sh
npm install
cp .env.example .env     # STEEL_API_KEY and ANTHROPIC_API_KEY; OPENAI_API_KEY to transcribe your voice
npm run dev              # http://127.0.0.1:4310
```

Needs Node >= 22.19.

1. **Teach.** Press **New teaching**, enter a URL, allow the microphone, and do the task in the live browser while you say what you are doing, why, and what "done" looks like. Press **Stop**.
2. **Compile.** After about 15 seconds the Flue compiler (`agents/compiler.ts`) has written numbered instructions, the inputs (values that change, passwords marked secret), what needs your OK, done-when checks, and questions for you.
3. **Edit.** **Edit** changes the instructions, inputs and guard rails (a warning shows `{{tokens}}` that match no input). **Rebuild from the recording** compiles again from the saved demo.
4. **Run.** Fill in the inputs and press **Run with AI**. The Flue runner (`agents/runner.ts`, an LLM) follows the instructions in a fresh Steel browser while you watch.

What you see during a run: the live view of the browser (watch only), a log of every action with the model's reason, and a status badge.

- **Approvals.** Before anything that submits, pays, sends, signs or deletes, the run stops and shows **Approve / Decline**. Auto-approve is off unless you tick it.
- **Take-over.** For a CAPTCHA, a verification code or an unexpected login, the AI hands you the browser: the live view becomes interactive. Do the step, then press **I've done it**.
- **Stop** ends a run at any time. A finished run shows a summary, the final URL and a screenshot.

Steel's practice login works for a first try: `https://steel.dev/practice/login`, user `tomsmith`, password `SuperSecretPassword!`.

## How it works

| Part | Files | What it does |
|---|---|---|
| Teach | `lib/teach.ts`, `lib/recorder.js` | Opens a Steel session and records role, accessible name, selector and typed value of each step. Passwords and one-time codes are saved as `{{secret}}`. |
| Compile | `agents/compiler.ts`, `lib/compile.ts`, `lib/task-schema.ts` | A Flue agent (`COMPILE_MODEL`, default `anthropic/claude-opus-5-5`) reads the trail and narration and saves a `TaughtTask` with the `save_task` tool. A model failure surfaces its reason (`Compile failed: ...`); a timeout cancels the model run. |
| Edit | `app/components/TaskEditor.tsx`, `PUT /api/procedures/<id>` | Server-validated edits: http(s) start URL, non-empty title and instructions, 200 KB body limit. |
| Run | `agents/runner.ts`, `lib/runs.ts`, `lib/run-prompt.ts` | One Flue instance per run (instance id = run id). The system prompt is built from the task and the demo's trail as hints. |
| Browser tools | `lib/browser-tools.ts`, `lib/guards.ts` | Playwright on the run's current page: snapshot, click, type, select, check, press, navigate, back, wait, switch tab. Secrets are typed by code and redacted everywhere. 120 actions at most. |
| Control tools | `lib/run-tools.ts` | `request_approval`, `ask_person`, `finish_run`. They end the turn; the person's answer arrives later as a signal. |
| UI + API | `app/` | Procedure list, teach screen, instructions view and editor, run panel; route handlers under `app/api/`. |

Everything for a session is saved under `runs/` (git-ignored): `steps.json`, `narration.*`, `task.json` (the instructions) and `instructions.md`. Finished runs write `runs/run-<id>/run.json` and `final.png`. Sessions taught before the instructions format have `procedure.json`; they are converted on read, shown as "legacy", and can be rebuilt.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` / `npm start` | The app at http://127.0.0.1:4310 |
| `npm run smoke` | Recorder check on Steel's practice login (no Claude needed) |
| `npm run e2e` | Live: teach the practice login (simulated person), compile it, run it with the LLM, check it succeeded and no secret leaked |
| `npm run e2e -- form` | Live: teach a pizza order on `httpbin.org/forms/post`, compile it, run it with different customer details and `autoApprove` off. Checks that the run asked for approval before submitting, finished `succeeded`, and the final page shows the new customer's name |
| `npm run recompile -- <procedure id>` | Rebuild `task.json` from a session's saved steps and narration |
| `npm run run -- <procedure id> '{"input":"value"}' [--auto-approve]` | Run a saved task from the terminal; approvals asked on stdin. Secrets come from `SECRET_<NAME>`. Ctrl-C stops the run and releases the Steel session |
| `npm test` | Unit tests |
| `npm run typecheck` / `npm run build` | Types / production build |

Scripts keep Flue's state in memory (`FLUE_DB=:memory:`) so they never fight the server over `runs/flue.db`.

## Limits to know

- **Steel free plan: sessions end after 15 minutes.** Teaching is capped at 14; a run at 13.5 minutes (status `error`, "time limit"), 120 actions, and 10 minutes waiting for a person. Closing the tab mid-teach leaves the browser billing until the timeout.
- **Runs live in memory.** Restarting the server forgets live runs and a run cannot resume (its browser connection is in memory). Finished runs are still read from `runs/run-<id>/run.json`.
- **Google CAPTCHAs Steel's datacenter browsers.** The run then asks a person to take over the browser; it cannot solve them itself.
- **The approval guard goes by button name plus `approval_before`.** A click is refused unless a person approved it when its accessible name matches submit / send / pay / sign / delete / remove / confirm / place order / purchase / transfer / lodge / file. An approval names the action, covers one such click, only on the page where it was given, and lapses after three more actions other than typing, ticking, selecting and looking at the page. A harmless-sounding button that does something big is not caught: list it under "approval before" when you teach. Page text is treated as data, but prompt injection is not solved.
- **The model can still get things wrong.** Review the instructions before running.
- Several runs can be active at once; each has its own Steel session and Flue instance. The live view binds to 127.0.0.1 here; in AQD it must sit behind login.
- Steel Cloud is not hosted in the UAE and keeps recordings 7 days on the free plan.
- **`@earendil-works/pi-ai` and `pi-agent-core` are pinned to 1.4.0** with `overrides` in `package.json`, because pi-ai 1.7 breaks `@flue/runtime` 2.3.0 (`does not provide an export named 'Type'`). Remove the override when Flue supports newer versions.

## Not built yet

- **Logins need a person.** Steel profiles (`persistProfile` / `profileId`) would let a person sign in once in the live view; codes sent to a phone (for example UAE PASS) still need a person each time.
- **Writing it into an AQD matter** (a template or taught-procedure block, approval requests).
- **Narration timing.** The transcript is not aligned to step times.
