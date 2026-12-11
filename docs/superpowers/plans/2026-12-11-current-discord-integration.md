# Current Discord Bridge Integration Plan

> **For agentic workers:** Use superpowers:executing-plans inline. The user has approved preserving and applying this update.

**Goal:** Integrate origin/main 09b8e13 into the installed bridge while retaining all installed local fixes, then safely roll it out to the existing M1 and M4 installations.
**Architecture:** Snapshot installed source and untracked additions on an isolated integration branch. Merge upstream, reconcile interactions and regressions, build an immutable release with rollback backups, then restart only idle runners using the supported manager.
**Tech Stack:** Node.js, TypeScript, Vitest, Discord, Codex App Server.
**Spec:** User message 1580834882442108939, preserve current changes and apply update; inspect same-account company Mac reachability.

## Global Constraints
- Preserve photo conversion and bounded size handling, concise hub notices, browser tab grant code, shared approvers, guardian official approval flow, command precheck, delivery recovery, and inject rate limits.
- Preserve conversations, credentials, registry, workspaces and in-flight jobs. Do not change model or approval policy.
- Do not alter Tailscale routes, company files or unrelated Docker state.
- No active-turn interruption. Keep old release and rollback available.

## Review Focus
- Discord image response format/size differs from attachment metadata.
- Unauthorized users and wrong-channel button/reply interactions must be rejected.
- New upstream request cancellation must not leave approvals or questions pending.
- Concise injected notices must not change full agent input or attachment handling.
- Updating shared files must not break modules still loaded by active runners.

### Task 1: Preserve and integrate
- [x] Snapshot installed dirty tracked/untracked source outside running checkout.
- [ ] Run existing baseline tests and record failures.
- [ ] Merge 09b8e13 into preserved installed version; resolve conflicts retaining both behaviors.
- [ ] Run focused interaction, inject, image and approval regressions; fix demonstrated merge failures.

### Task 2: Verify release
- [ ] Run npm run check, npm test, npm run build, and protocol:check.
- [ ] Review combined changes for lost local fixes and security-boundary regressions.
- [ ] Commit verified integration and create deployment manifest/rollback backup.

### Task 3: Roll out and confirm
- [ ] Inventory live M1/M4 runners and active turns using metadata only.
- [ ] Publish built files safely and register slash commands; restart idle canary and confirm health.
- [ ] Restart remaining idle bots without waking stopped bots; defer active/self restart to a safe boundary with explicit verification.
- [ ] Record hashes, states, unresolved items and company-Mac connectivity separately.
