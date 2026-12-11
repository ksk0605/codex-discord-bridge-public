# Empty MCP approval delivery implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement this bounded repair.

**Goal:** Deliver valid zero-field MCP confirmation requests to the Discord owner instead of cancelling them before display.

**Architecture:** Keep the existing question router, origin binding, owner checks, expiry and cancellation lifecycle. A validated empty object form renders an explicit allow/deny prompt and returns acceptance only after the owner replies to that exact prompt. No persistent permission grant or automatic acceptance.

**Tech Stack:** TypeScript, existing DiscordQuestionRouter, Vitest.

**Spec:** Existing authorized Computer Use repair; HANDOFF.md in the parent task directory records evidence. The user has asked for autonomous resolution rather than repeated design confirmations.

## Constraints and review focus
- Preserve credential-form rejection, unsupported schema rejection, origin/channel/owner matching, resolved and expired request rejection.
- Empty JSON replies are not approval; only the offered explicit decisions count.
- Keep current approval policies, identities, OS permissions and native service validation unchanged.
- Scope runtime rollout to admin; preserve the live conversation and other bots.

## Task 1: Empty confirmation route
- [x] Add regression tests in tests/discord/question-router.test.ts: valid empty forms reach the owner, no result before explicit answer, wrong owner/channel/unknown input cannot approve, deny/expiry remain non-accepting, malformed/secret requests remain cancelled.
- [x] Observe the regression fail against src/discord/question-router.ts.
- [x] Allow validated zero-field forms and provide explicit decision rendering/parsing in the existing router.
- [x] Run focused tests, npm run check, npm test, npm run build; review the small diff and commit.
- [ ] Apply the tested commit to the installed checkout without changing other work, restart only idle admin, verify the actual CUA request reaches the owner. Do not claim Chrome access until a real approved read succeeds.

## Validation
- Empty confirmation regression initially failed because no prompt was posted.
- Hidden/truncated confirmation regression initially failed, then passed after rejecting incomplete scope text.
- Focused router suite: 15 passed. Full suite: 49 files, 1,284 tests passed.
- `npm run check`, `npm run build`, `git diff --check`: passed.
- Review: existing source/channel/owner binding, cancellation and expiry remain in place; no automatic or persistent grant is introduced.
- Live CUA approval and actual Chrome read remain pending the admin-only rollout.
