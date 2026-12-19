---
'@nicknisi/pi-shared': minor
'@nicknisi/pi-agent-urls': patch
'@nicknisi/pi-answer': patch
'@nicknisi/pi-ast-grep': patch
'@nicknisi/pi-btw': patch
'@nicknisi/pi-codesearch': patch
'@nicknisi/pi-compact-tools': patch
'@nicknisi/pi-fast': patch
'@nicknisi/pi-header': patch
'@nicknisi/pi-heads-up': patch
'@nicknisi/pi-recap': patch
'@nicknisi/pi-session-name': patch
'@nicknisi/pi-video': patch
---

Expose lightweight shared helpers through subpath exports so extensions that only use those helpers no longer load the subagent and workflow runtimes.
