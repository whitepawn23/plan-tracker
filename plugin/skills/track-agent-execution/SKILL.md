---
name: track-agent-execution
description: Use Plan Tracker to create, maintain, and display persistent work plans through MCP when executing tasks with multiple stages, milestones, or verification steps. Includes architecture, audits, data processing, implementations, text deliverables, and resumed work. Skip simple questions, translations, one-off lookups, and proposals for future work.
---

# Track agent execution

Use Plan Tracker with synthetic data only. Write plan content in the user's language unless they explicitly request another language. Preserve the user's wording and Unicode content. In Codex, the primary agent tracks execution with `plan_*` and avoids a duplicate `update_plan` checklist. Use a Plan Mode proposal as input once execution starts.

## Find the plan

- Start tracked work with `plan_get({})`. For a status-only request, report that result and open the panel only if asked. Reuse a matching active plan and its activity IDs. Search with `plan_list` only when an earlier match is plausible. Read a matching inactive plan by ID and use `plan_activate` before editing it. The panel selector only changes the view.
- If no plan matches, create one before the first new milestone. When incorporating a plan defined in the conversation, preserve its scope, stage boundaries, and evidenced states. Keep completed stages distinct and flag gaps or differences in calculated progress.
- Use meaningful root activities and one level of subactivities where needed. Give each new activity a short title and a specific objective and scope, preferably in 100–300 characters. Summarize the plan objective in its description in at most 240 characters without repeating the title.

## Track execution

- On supported hosts, open `plan_panel` for the conversation's first visible plan. If the panel was already opened in this conversation, reuse it when creating or activating another plan. Its selector lists the conversation's plans. Another `plan_panel` call can create a separate view. Reopen only on request or when context indicates the panel was closed and needs to be shown. Do not probe for panel state.
- Mark each executable activity `in_progress` when starting it. Multiple activities can remain in progress while their work is underway. Record actual milestones and combine handoffs in one update when practical. Preserve completed work and IDs when adapting scope. Mark work complete when its scope is satisfied. Read history only when a decision depends on earlier revisions.
- Use `blocked` for a real impediment and `deferred` for deliberate postponement. Supply the corresponding reason. Resume deferred work only with justification. Use `cancelled` for work removed from scope. Continue independent work when possible, and leave the plan open while work remains blocked or deferred.
- Never use `set_status` on an activity with children. The server automatically derives its state and progress from its subactivities. Use `parentActivityId` to add or reorder children. You can add pending children to a root in any state. After splitting an activity, mark each child where work is continuing `in_progress`. Changing the title or description of completed executable work returns it to `pending` and recalculates the enclosing stage.

## Write and recover

- Use the latest returned revisions. Send `expectedRevision` for activity changes and `expectedSelectionRevision` when switching plans or updating without a plan ID. Switch only after a justified transition of any activity in progress. Never complete, cancel, or defer work merely to switch plans. Set `replaceUnfinished` only after an explicit decision.
- On `derived_status`, identify and remove parent activity status changes from the batch. Reread and reconcile the plan when needed, then resend only valid changes with a new `operationId`.
- On conflicts, temporary storage errors, or uncertain writes, reread the affected plan or active selection and reconcile before retrying. Reuse an operation ID only for the exact original request. Use a fresh ID for changed arguments. When tracking is unavailable or a write is declined, continue the user's work and report the gap. On recovery, record only missing milestones that are authorized.
