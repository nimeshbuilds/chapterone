# ChapterOne SOC runbook

ChapterOne is a macOS and Windows Electron writing app. The assets at risk are authors’ manuscripts, revision history, character photos, narration, provider credentials, and the installers distributed to readers. There is no ChapterOne backend or automatic crash upload. Scope cases by app version, platform, selected provider or export format, and distribution channel. The [organization SOC guide](https://github.com/nimeshbuilds/.github/blob/main/bot/soc.md) defines team roles and escalation. Use the [repository reporting policy](../SECURITY.md) for confidential reports.

## What to protect

| Boundary | Control and evidence |
| --- | --- |
| Book content to desktop privileges | The sandboxed renderer uses individual preload methods. Privileged IPC checks the exact top-level app frame. Generated prose goes through the shared HTML sanitizer. Generated art is rasterized in an offline session. Review the [sender and offline guards](../src/main/security.js), [preload](../src/main/preload.js), and [export sanitizer](../src/main/export/sanitize.js) when a PR changes the reader or adds an export. |
| Desktop to external services | Claude Code, Codex, and Grok run as external CLIs. Gemini text and image requests, ElevenLabs narration, and SMTP delivery have separate destinations and credentials. Provider fallback can change who receives manuscript context. Trace the selected feature, fallback order, user action, and data class using the [architecture map](../docs/ARCHITECTURE.md) and [CLI launcher](../src/main/cli/spawn.js). |
| Settings and library to disk | OS-backed storage protects saved credentials. Books, exports, photos, and audio are ordinary local files. Check both current and backup settings during migrations. Preserve unreadable settings for recovery. The [store](../src/main/store.js) and [regression cases](../test/releaseSafety.test.js) establish the expected behavior. |
| Build to published installer | macOS requires signing and notarization. Windows signing exceptions apply only under the version-specific process. Compare the tag, build run, platform, artifact SHA256, and applicable signing decision. [Signing policy](../SIGNING.md) · [Release workflow](../.github/workflows/release.yml) |

## Triage and handoff

- **Desktop reviewer:** For a change to IPC, storage, or export, identify the privileged operation and its guard. Document the code path and affected format. A changed guard or failing test is a review finding. A report of unintended disclosure needs the observed recipient, time, and data class, with all content redacted.
- **Provider reviewer:** Compare expected versus observed destination and feature. Record whether fallback, research, voice cloning, or mail delivery was selected. Use provider names and synthetic markers in the case. Keep prompts, voice samples, manuscript excerpts, account names, and tokens out of issues and bot transcripts.
- **Release reviewer:** Triage [CodeQL](../.github/workflows/codeql.yml), dependency audit results, and [native CI](../.github/workflows/ci.yml) by affected version and distribution path. Escalate a published installer mismatch or credible credential exposure to the SOC lead immediately. Privately request minimal user evidence where local activity is relevant.

## Patch, recover, and close

Follow [repository instructions](../CLAUDE.md). With Node 22.12+ and the lockfile installed via `npm ci`, run `npm test` before committing. Match fixes to the relevant suites, including [IPC and revision tests](../test/revisionIpc.test.js). Run `npm run verify` for syntax, unit tests, and dependency audit. For renderer, IPC, PDF, or art changes, run `npm run test:smoke` with its scripted provider and disposable library. Record any OS coverage still pending in native CI.

For a distribution incident, have the release maintainer pause promotion, preserve the signed artifact and build identifiers, and follow the [release procedure](../docs/RELEASING.md) for a corrected version. For exposed credentials, identify the affected service and coordinate revocation with the account owner. Clear-data operations cannot revoke provider access or remove external exports. Close with the fix commit, regression result, affected and corrected versions, and the maintainer’s decision on user notification.
