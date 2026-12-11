---
name: track-agent-execution
description: Save requested work plans with concrete stages in Plan Tracker, including plans for later execution. Track active or resumed work with distinct milestones or checks and report progress on existing plans. Skip simple requests, exploratory outlines, and requests to keep the plan only in chat.
---

# Track agent execution

Use synthetic data only. Write plan content in the user's language unless they explicitly request another language. Preserve Unicode. In Codex, use `plan_*` for the persistent plan and keep a single checklist. Reuse any plan already drafted in the conversation, including a Plan Mode proposal, subject to the host's restrictions on writes.

## Find the plan

- Start with `plan_get({})`. For a status-only request, report the result and open the panel only if asked. Reuse a matching active plan and its activity IDs. Search with `plan_list` only when an earlier match is plausible. Read a matching inactive plan by ID and use `plan_activate` before editing it.
- If no plan matches, create it when the plan is the requested deliverable or before the first milestone of tracked execution. Leave new activities `pending` until work starts. When incorporating work from the conversation, preserve its scope and stage boundaries and record only evidenced progress.
- Use meaningful root activities and one level of subactivities where needed. Give each new activity a short title and a specific objective and scope, preferably in 100–300 characters. Summarize the plan objective in its description in at most 240 characters without repeating the title.

## Track execution

- On supported hosts, open `plan_panel` for the first visible plan. Reuse the panel for later plans in the conversation. Its selector changes only the view. Reopen only on request or when the context shows the panel was closed and needs to be shown.
- Mark each executable activity `in_progress` when starting it. Multiple activities can remain in progress while their work is underway. Record actual milestones and combine handoffs in one update when practical. Preserve completed work and IDs when adapting scope. Mark work complete when its scope is satisfied. Read history only when a decision depends on earlier revisions.
- Use `blocked` for a real impediment and `deferred` for deliberate postponement. Supply the corresponding reason. Resume deferred work only with justification. Use `cancelled` for work removed from scope. Continue independent work when possible, and leave the plan open while work remains blocked or deferred.
- Use `set_status` and `reopen_activity` only on executable activities. The server derives a parent's state and progress from its children. Use `parentActivityId` to add or reorder children. After splitting an activity, mark the children where work is continuing `in_progress`. Changing the title or description of completed executable work returns it to `pending`.

## Write and recover

- Use the latest returned revisions. Send `expectedRevision` for activity changes and `expectedSelectionRevision` when switching plans or updating without a plan ID. Creating another plan selects it. If an active activity prevents switching, leave its state intact and explain the constraint. Set `replaceUnfinished` only after an explicit user decision.
- On `derived_status`, remove parent `set_status` or `reopen_activity` changes from the batch. Reread and reconcile the plan when needed, then resend valid changes with a new `operationId`.
- On conflicts, temporary storage errors, or uncertain writes, reread the affected plan or active selection and reconcile before retrying. Reuse an operation ID only for the exact original request. Use a fresh ID for changed arguments. When tracking is unavailable or a write is declined, continue the user's work and report the gap. On recovery, record only missing milestones that are authorized.
