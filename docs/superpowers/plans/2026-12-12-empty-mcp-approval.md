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


## Live verification and button follow-up
- The real Chrome elicitation was posted to Discord after the admin restart. It waited for input instead of immediately cancelling.
- The owner sent plain `승인` messages twice; neither referenced the approval card, so both pending requests expired without granting access.
- Add card-local approve/decline buttons for empty confirmations. Keep explicit reply support. Do not infer approval from ordinary conversation messages.
- Bind clicks to the existing pending card, channel, configured owner and live owner. Reject unknown actions, ordinary-question cards, expired or replayed clicks. No persistent grant.
- Remove controls after resolution, cancellation or expiry, including late delivery; clearing failures do not change the approval result.
- Route the actual Discord button event through the same question router before the separate command-approval handler.
- Red/green regression: 8 failures before implementation; focused 90 tests passed afterward.
- `npm run check`, `npm run build`, `git diff --check`: passed. Full suite: 49 files, 1,288 tests passed.
- Live button delivery and an approved Chrome read remain pending the next admin-only idle restart.


## Gateway click regression
- Live follow-up exposed a missed integration boundary: DiscordJsGatewayTransport.onButton filtered out every custom ID outside the command-approval prefix, including the new confirmation cards.
- Add the shared question-button prefix to that transport filter. All owner/card/channel/expiry checks remain in the question router.
- Integration regressions now create the actual Discord message components, emit an InteractionCreate event using that component ID, route through the real transport and adapter to the real router, reject a non-owner, and accept/decline for the owner.
- Both integration tests failed before the fix (zero replies) and passed afterward. Focused 92 tests passed; full 49-file suite 1,290 tests passed; check/build/diff-check passed.
- Live owner click and Chrome read still required before declaring the access repaired.
