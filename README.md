# aqd-teach-agent

Teach the agent a browser task by doing it once, then let an AI agent follow your instructions.
A Next.js app on top of **Steel Cloud** (free plan works) and the **Flue** agent framework. No VM and no self-hosted browser.

```text
you do the task in Steel's live view ──► steps + narration ──► Flue compiler ──► instructions ──► (next PR) an LLM follows them
       (Teach screen, mic recording)        (runs/<id>/)        (one agent)      (review them)      in a fresh Steel browser
```

Your demo and your voice are *instructions*, not a script to replay: a model reads them and drives a new browser,
so it can cope with a page that looks a bit different.

## Try it

```sh
npm install
cp .env.example .env     # STEEL_API_KEY and ANTHROPIC_API_KEY; OPENAI_API_KEY to transcribe your voice
npm run dev              # http://127.0.0.1:4310
```

Needs Node >= 22.19.

1. **New teaching**: enter a URL, press **Start teaching**, allow the microphone, and do the task in the browser that
   appears. Click inside it and type. Say what you are doing, why, and what "done" looks like. Press **Stop**.
2. After ~15 seconds the **instructions** open: numbered steps in plain words, inputs, what needs a person's OK,
   done-when checks, stop-and-ask conditions, and questions for a reviewer.
3. **Run it**: the LLM runner arrives in the next PR; for now the run panel is a placeholder.

The sidebar keeps every procedure. Sessions taught before this change show a "legacy" badge (their old step list is
converted on read) and can be rebuilt as instructions with **Rebuild instructions**.
Steel's practice page works for a first try: username `tomsmith`, password `SuperSecretPassword!`.

## How it works

| Part | File | What it does |
|---|---|---|
| Teach | `lib/teach.ts`, `lib/recorder.js` | Opens a Steel session and injects a recorder into every page. It logs role, accessible name, CSS selector and typed value. Passwords and one-time codes are saved as `{{secret}}`. Steel's own traces are saved too. |
| Trail | `lib/trail.ts` | Turns the recorded steps into a compact numbered text trail (noise merged, secrets kept as `{{secret}}`). |
| Compile | `agents/compiler.ts`, `lib/compile.ts`, `lib/task-schema.ts` | A [Flue](https://flueframework.com) agent (`COMPILE_MODEL`, default `anthropic/claude-opus-5-5`) reads the trail and the narration and saves the instructions through a `save_task` tool. |
| Flue runtime | `lib/flue.ts` | Boots Flue once per process inside the Next.js server (state in `runs/flue.db`). Agents are listed in `AGENTS`. |
| Transcribe | `lib/transcribe.ts` | Narration to text with OpenAI, as the matter agent does for voice notes. Optional. |
| Run | _next PR_ | An LLM agent follows the instructions in a fresh Steel browser through Playwright tools. |
| UI + API | `app/` | Sidebar of procedures, teach screen, instructions view and run panel; route handlers under `app/api/`. |

Everything for a session is saved under `runs/` (git-ignored): `steps.json`, `traces.json`, `narration.*`,
`task.json` (the instructions) and `instructions.md`. Older sessions have `procedure.json` instead.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | The app at http://127.0.0.1:4310 |
| `npm run smoke` | Recorder check on Steel's practice login, no Claude needed |
| `npm run e2e` | Teach (simulated person) then compile into instructions, on the practice login |
| `npm run recompile -- <procedure id>` | Rebuild `task.json` and `instructions.md` from a saved session's steps and narration (also `POST /api/procedures/<id>/recompile`) |
| `npm run typecheck` / `npm run build` | Types / production build |

## Not built yet

- **The LLM runner and run panel** (next PR), then **editing instructions** in the UI.
- **Logins need a person.** Steel profiles (`persistProfile` / `profileId`) would let a person sign in once in the live
  view; codes sent to a phone (e.g. UAE PASS) still need a person each time.
- **Writing it to an AQD matter** (template / taught-procedure block, approval requests).
- **Narration timing.** The transcript isn't aligned to step times yet.

## Limits to know

- Steel free plan: sessions end after 15 minutes (teaching capped at 14). Closing the tab mid-teach
  leaves the browser billing until timeout.
- Open sessions are kept in server memory: restarting `npm run dev` forgets sessions in progress.
- The live-view link controls the browser for whoever holds it. The app binds 127.0.0.1; in AQD it must sit behind login.
- Steel Cloud is not hosted in UAE and keeps recordings 7 days on the free plan.
- `@earendil-works/pi-ai` and `pi-agent-core` are pinned with `overrides` in package.json, because pi-ai 1.7 breaks
  `@flue/runtime` 2.3.0 (`does not provide an export named 'Type'`).
- Scripts keep Flue's state in memory (`FLUE_DB=:memory:`) so they never fight a running server over `runs/flue.db`.
