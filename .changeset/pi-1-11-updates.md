---
'@nicknisi/pi-ast-grep': patch
'@nicknisi/pi-claude-compat': patch
'@nicknisi/pi-cloak': patch
'@nicknisi/pi-compact-tools': patch
'@nicknisi/pi-shared': minor
---

- **pi-ast-grep, pi-cloak, pi-claude-compat:** Align path handling with Pi 1.11: keep leading `@` literal (no longer stripped by file tools), and in `pi-claude-compat` try paths as written before macOS and plain-space fallbacks.
- **pi-compact-tools:** Cache expanded `Frame.render()` output across unchanged renders so Pi 1.11's unchanged-component and `ToolExecutionComponent.selfLines` caches apply to expanded tool rows too.
- **pi-shared:** Add the `clef-2` preset (`cloudflare-workers-ai/@cf/cloudflare/clef-2`) to `CLASSIFIER_PRESETS`, and dispose self-created fallback `ModelRuntime` instances via `ModelRuntime.dispose()` (leaving borrowed parent runtimes untouched).
