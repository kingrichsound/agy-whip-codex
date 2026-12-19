---
name: codex-overseer
description: >-
  On-demand overseer workflow for delegating coding, refactoring, debugging,
  testing, or read-only code review tasks to the official OpenAI Codex CLI via
  this plugin's MCP proxy and sidebar monitor. Trigger ONLY when the user
  explicitly asks to use Codex, delegate/assign work to Codex, whip/follow up
  on a Codex job, open the Codex monitor panel, or change Overseer Dragon-Speak.
---

# Codex Overseer Workflow

Use this skill only when the user explicitly asks to delegate work to Codex,
follow up on an existing Codex task, run a Codex-assisted review, open the
Codex monitor panel, or change Overseer Dragon-Speak.

Use this plugin's mounted MCP tools by the tool names below. Antigravity
automatically namespaces the server using the plugin's install directory name,
so locate the tools in the current tool list whether the directory is named
`agy-whip-codex`, `codex-whip`, or something else. The plugin proxies the
official native `codex app-server --stdio` runtime, applies the user's saved
settings (initially `gpt-6.2-sol` with `high` reasoning effort), enforces the
sidebar sandbox ceiling on every turn, and streams live progress into the side
pane.

## Optional task routing

Default to **Manual** (saved settings and explicit overrides). Only when the user
explicitly requests **Eco**, **Balanced**, or **Throughput** for Codex delegation,
read [task routing](references/task-routing.md) before dispatch. This request
authorizes per-task `model` and `reasoning_effort` overrides for that assignment
and its follow-ups. Keep speed, permissions, and saved settings separate.
A profile name alone never starts a job.

## Mounted MCP Tools

- Pass `session_id` from the current Antigravity `Conversation ID` in `<user_information>` when opening the monitor, dispatching, listing jobs, or looking up an individual job. This scopes the monitor and job lookups to the current conversation.
- `open_codex_monitor` opens or refreshes the sidebar monitor (`Codex 监工`) bound to `session_id` and accepts optional `dragon_speak_level: "L0" | "L1" | "L2" | "L3"`.
  - Call `open_codex_monitor(session_id=<Conversation ID>)` before composing the first `codex_dispatch` prompt in a conversation. This binds the side pane and reads the current `dragon_speak` level. If the user requests live monitoring for a running job, call it with the same Conversation ID.
- `codex_dispatch`: Starts a new Codex thread and turn. Along with `prompt` and `session_id`, accepts `title`, `cwd`, `sandbox`, `model`, `reasoning_effort`, `service_tier`, `developer_instructions`, `wait_seconds`, `agent_name`, `worktree`, and `enable_board`.
  - Omit `model`, `reasoning_effort`, and `service_tier` unless the user asks for a one-off override (for `service_tier`, pass `default`, `fast`/`priority`, `ultrafast`, or `auto`/`inherit`).
  - Pass `sandbox: "read-only"` for research or Code Review requests.
- `codex_whip`: Sends a follow-up turn on an existing Codex thread (`job_id`, `session_id`, `prompt`, optional `model`, `reasoning_effort`, `service_tier`, `wait_seconds`), reapplies the current sandbox ceiling, and increments the whip counter.
- `codex_status`: Reads the job status, final Codex response, and frozen `git diff --stat`. Omit `job_id` to list jobs.
- `codex_trace(job_id, ...)` reads timestamped execution events on demand. When you need to verify what Codex executed, pass `types: ["cmd", "patch", "tool", "search", "error"]` to inspect commands, exit codes, touched file paths, tool calls, and errors. Pass the returned `next_offset` as `offset` to read the next page. The default `limit` is 30 and the maximum is 100.
- `codex_abort`: Sends a native `turn/interrupt` signal to stop a running job.
- `codex_worktree_cleanup(job_id, session_id, force?)` removes a terminal job's detached worktree. Use `force` only when the user has authorized discarding any remaining changes.
- `board_pin(session_id, key, title, content)` publishes a shared contract. `board_read(session_id, since_seq?, limit?)` reads it and the message feed. `board_post(session_id, body, type?, to?, from?)` posts a message. `board_clear(session_id, target?, pin_keys?, message_seqs?, before_seq?)` clears all pins and messages (default), clears one section (`target: "pins" | "messages"`), or selectively unpins contracts (`pin_keys`) and deletes messages (`message_seqs` or `before_seq` while keeping `seq` monotonic). Every board call requires the current Conversation ID.

## Overseer Dragon-Speak (Optional L0–L3)

- When the user explicitly asks in chat to enable, change, or turn off Dragon-Speak (e.g., "把龙语调到 L2" or "关回 L0"), call `open_codex_monitor(session_id=<Conversation ID>, dragon_speak_level=<level>)` to save the level and sync the sidebar pill immediately.
- Follow `[dragon_speak: L1]`, `[dragon_speak: L2]`, or `[dragon_speak: L3]` appended by the Overseer server only when writing Overseer → Codex `codex_dispatch.prompt`, `codex_whip.prompt`, or `board_post.body`.
- Apply the level to openings, intent, review judgments, and rework feedback. Keep user-facing main chat in its usual tone.
- Keep file paths, identifiers, commands, constraints, and acceptance criteria precise. Write code, comments, docs, commit messages, and `developer_instructions` in ordinary engineering language.
- A keepalive reuses that level's existing directive. On `[dragon_speak: L0]` or when the note is absent, immediately use plain, direct engineering prose.
- If `codex_dispatch`, `codex_whip`, or `board_post` returns `dragon_speak_sync_required`, nothing was dispatched or posted yet. Immediately rewrite the `prompt` or `body` using the returned directive (or plain engineering prose for `L0`) and retry once in the same turn.

## Parallel Delegation

1. Identify independent slices of work. Use `board_pin` with the current `session_id` to record interface contracts, file ownership, and the checks each worker should run.
2. Dispatch each slice with the same `session_id`, a distinct `agent_name`, and `wait_seconds: 0`. Set `worktree: true` for concurrent Git writers. Each writer starts at the repository's committed `HEAD` in a detached worktree. Include any required uncommitted context in the task specification. Read-only jobs and non-Git directories skip worktree creation.
3. Tell each worker to read the pinned contracts and post a `handoff` when ready for review or a `question` or `blocker` if it needs a decision. The thread's `overseer_board` tools use its locked conversation and role. Use raw role names such as `backend` and `overseer` as `to` values. The sidebar displays these as mentions. `enable_board` defaults to true when `session_id` is supplied explicitly.
4. Wait on all current turns in one command. Use `--mode any` to review whichever finishes first or `--mode all` for a shared checkpoint.

   ```text
   node <waiter-path> --data-dir <data-dir> --jobs cx_backend:0,cx_frontend:0 --mode any
   ```

   Reuse the waiter path and data directory from the dispatch response. Append `--board-session <conversation-id> --board-since <seq>` to wake for a newer message to `overseer`, a question, or a blocker. On `trigger: "board_alert"`, read the board, handle the alert, and advance the cursor past the last message handled. When paging an incremental read, advance from the last returned message's `seq`.

   Copy `--keepalive-until` from the dispatch response when present. On exit 0 with `{"keepalive":1}`, immediately rerun the same `wait-job.mjs` command with the latest `--board-since` and original `--keepalive-until`. Send no user-facing text and do not call `codex_status`.
5. A board post is asynchronous. To wake an idle `@agent` worker, use `codex_whip` with its `job_id` and the same `session_id`. Tell it which message or pin to read. Cap automated handoffs at two hops by default and three at most. At the cap, handle the work directly or report the blocker.
6. Inspect each worktree's changes, integrate them into the original repository, and verify the combined result. Run `codex_worktree_cleanup` after merging. Git refuses to remove a dirty worktree by default.

## Wait for Completion

1. If `codex_dispatch` or `codex_whip` returns `status: running`, copy the complete `node .../scripts/wait-job.mjs --data-dir ... --job ... --whip ...` command from the reply. The whip number selects the current turn's completion signal.
2. Run the command in the background with Antigravity's `run_command`, using `WaitMsBeforeAsync=500` and `NotificationTimeoutSeconds=600`.
3. Stop calling tools and wait for Antigravity's reactive completion notification.
4. On exit 0 with `{"keepalive":1}`, send no user-facing text and do not call `codex_status`. Immediately rerun the exact same `wait-job.mjs` command as in step 2.
5. After the waiter reports a terminal status, call `codex_status(job_id, session_id)` once to read the final result. If the waiter exits with code 2, check the job once and start a new waiter if it is still running.

## Choose the Right Track

### Track A: Read-Only Code Review / Investigation
1. Frame the review scope clearly (`cwd`, exact files to inspect, focus areas, and explicit instruction NOT to modify files).
2. Call `codex_dispatch` with `sandbox: "read-only"`.
3. If the job is still running, use the completion waiter above.
4. Verify key findings yourself against the code, then present a concise prioritized summary to the user. **Stop here unless the user asks you to fix the findings.**

### Track B: Implementation / Refactoring / Bug Fixing
1. **Frame before dispatching**: Read the relevant files yourself first and write a crisp spec (Goal, Scope/Files, Constraints, Verification commands).
2. **Dispatch.** Call `codex_dispatch` with a clear `title` and absolute `cwd`. If the job is still running, use the completion waiter above.
3. **Independent Verification**: Never blindly trust Codex's self-report. Inspect `git diff`, read modified files, and run tests/build/lint yourself.
4. **Bounded Whip Loop.** If verification finds bugs, missing edge cases, or failing tests, call `codex_whip(job_id, session_id, prompt)` with concrete evidence (exact file/line issues, error output, acceptance criteria). Use the completion waiter for each round that runs in the background.
   - **Stop-loss**: At most **2–3 rework rounds** (`whip_count <= 3`). If still stuck after 3 rounds, stop whipping and either take over directly or report the blocker to the user.
5. **Handoff**: Summarize what changed, how many whip rounds were used, and your verification results.
