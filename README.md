# aqd-teach-agent

Teach the agent a browser task by doing it once, then let it repeat the task.
A Next.js app on top of **Steel Cloud** (free plan works). No VM and no self-hosted browser.

```
you do the task in Steel's live view ──► steps + narration ──► Claude ──► procedure ──► replay in a new Steel browser
       (Teach screen, mic recording)       (runs/<id>/)        (one call)   (review it)    (approval pauses, final check)
```

## Try it

```sh
npm install
cp .env.example .env     # STEEL_API_KEY and ANTHROPIC_API_KEY; OPENAI_API_KEY to transcribe your voice
npm run dev              # http://127.0.0.1:4310
```

1. **New teaching**: enter a URL, press **Start teaching**, allow the microphone, and do the task in the browser that
   appears. Click inside it to type. Say what you are doing, why, and what "done" looks like. Press **Stop**.
2. After ~15 seconds the **procedure** opens: steps, inputs, approval points, done-when checks, stop-and-ask
   conditions, and questions for a reviewer.
3. **Run it**: fill the inputs (passwords are used for that run only), press **Run in a new browser** and watch the
   agent. Steps flagged for approval pause until you press Approve. A screenshot of the final page is shown at the end.

The sidebar keeps every procedure (one sample from Steel's practice login is in `runs/` if you kept it).
Steel's practice page works for a first try: username `tomsmith`, password `SuperSecretPassword!`.

## How it works

| Part | File | What it does |
|---|---|---|
| Teach | `lib/teach.ts`, `lib/recorder.js` | Opens a Steel session, injects a recorder into every page that logs role, accessible name, CSS selector and typed value. Passwords and one-time codes are saved as `{{secret}}`. Steel's own traces are saved too. |
| Compile | `lib/compile.ts`, `lib/procedure-schema.ts` | One `claude-opus-5-5` call with structured output turns steps + narration into a procedure. |
| Transcribe | `lib/transcribe.ts` | Narration to text with OpenAI, as the matter agent does for voice notes. Optional. |
| Run | `lib/runner.ts` | Replays steps with Playwright in a fresh Steel session: element by role and name first, recorded CSS second. Pauses on approval steps. Claude checks the final page against the done-when list. Secrets never reach the model or disk. |
| UI + API | `app/` | Sidebar of procedures, teach screen, procedure view and run panel; route handlers under `app/api/`. |

Everything for a session is saved under `runs/` (git-ignored): `steps.json`, `traces.json`, `narration.*`,
`procedure.json`, `procedure.md`, and per run `run-<id>/run.json` and `final.png`.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | The app at http://127.0.0.1:4310 |
| `npm run smoke` | Recorder check on Steel's practice login, no Claude needed |
| `npm run e2e` | Teach (simulated person) → compile → replay on the practice login |
| `npm run replay -- <procedure id> '{"username":"…"}'` | Replay from the terminal; `SECRET_<NAME>` env vars for secrets |
| `npm run typecheck` / `npm run build` | Types / production build |

## Not built yet

- **Repair when a step breaks.** A run stops with "Needs repair"; next is handing that step to an agent on the same
  Steel session and proposing the fix for review.
- **Logins that need a person.** Steel profiles (`persistProfile` / `profileId`) let a person sign in once in the live
  view; codes sent to a phone (e.g. UAE PASS) still need the person each time.
- **Editing a procedure** in the UI, and **writing it to an AQD matter** (template / taught-procedure block, approvals
  as matter requests).
- **Narration timing.** The transcript isn't aligned to steps by time yet; mixed Arabic-English is untested.

## Limits to know

- Steel free plan: sessions end after 15 minutes (teaching is capped at 14, runs at 10). Closing the tab mid-teach
  leaves the browser billing until that timeout.
- Open sessions are kept in server memory: restarting `npm run dev` forgets sessions in progress.
- The live-view link controls the browser for whoever holds it. The app binds to 127.0.0.1; in AQD it must sit behind login.
- Steel Cloud is not hosted in the UAE and keeps recordings 7 days on the free plan.
