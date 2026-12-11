# Scoped Approval Buttons Implementation Plan

> Execute inline with superpowers:executing-plans. The user delegated implementation in hub3100; existing preference is to complete authorized fixes without additional design approval.

**Goal:** Expose upstream-supported session and persistent choices on Discord approval cards, with exact scope and owner validation.
**Architecture:** Relay explicit owner clicks into the official protocol. Never create a bridge approval cache or synthesize persistence for unsupported requests. MCP Computer Use declares `_meta.persist`; return the chosen `_meta.persist` only for that exact request. Command approval uses offered `acceptForSession`, legacy exec `approved_for_session`, or the already supported exact execpolicy amendment.
**Tech Stack:** TypeScript, Discord.js, Codex app-server, Vitest.
**Spec:** hub3100; installed Codex0.177.0-alpha.2.1 generated schemas and bundled Computer Use policy.

## Constraints and review focus
- Show exact app/command scope, session versus saved rule; do not equate session to forever.
- No automatic approval, metadata invention, OS policy editing, or cross-app/request cache.
- Preserve owner/current-owner, card/channel, expiry, replay checks; persistent command clicks owner-only.
- Empty MCP form plus explicit official Computer Use app metadata only; unsupported/hidden scope offers no persistence.
- Preserve current one-shot behavior and reject unsupported session requests at the protocol boundary.
- Verify real Discord gateway clicks, protocol serialization, and late/expired clicks; test current schema metadata preservation.

## Tasks
- [x] Add failing router/protocol/gateway tests for native MCP session/always metadata, owner/replay protection, unsupported scope, and command session choices.
- [x] Implement narrow request-driven MCP persistence and command session responses; include scope and existing persistent-rule label.
- [x] Run focused regressions, full suite, check/build, and schema compatibility checks. Review exact scope and no implicit caching.
- [ ] Commit/push verified changes. Install and normally restart only admin after its current turn settles; verify loaded version and native Chrome approval. Other bots unchanged.

## Verification evidence
- Initial feature regressions: 8 failed before implementation; compatibility metadata and hidden-command scope regressions also demonstrated red first.
- Full suite: 49 files / 1,307 tests passed. Final display/legacy scope follow-up: 144 related tests passed.
- Final `npm run check` and `npm run build` passed. Installed CLI generated-schema check: compatible, `codex-cli 0.177.0-alpha.2.1`.
- Self-review: native metadata remains request-driven, owner/card/channel/expiry guards retained, session scope is never shown truncated, guardian override routing is unchanged. No independent subagent review used.
- Real native persistence after the owner selects the new card is still pending; do not equate unit/schema tests with that observation.
