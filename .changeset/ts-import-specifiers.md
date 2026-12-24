---
'@nicknisi/pi-answer': patch
'@nicknisi/pi-artifacts': patch
'@nicknisi/pi-ask-user-question': patch
'@nicknisi/pi-btw': patch
'@nicknisi/pi-checkpoint': patch
'@nicknisi/pi-claude-design': patch
'@nicknisi/pi-codesearch': patch
'@nicknisi/pi-composer': patch
'@nicknisi/pi-fast': patch
'@nicknisi/pi-handoff': patch
'@nicknisi/pi-header': patch
'@nicknisi/pi-heads-up': patch
'@nicknisi/pi-llm-council': patch
'@nicknisi/pi-mg': patch
'@nicknisi/pi-model-switch': patch
'@nicknisi/pi-relay': patch
'@nicknisi/pi-shared': patch
'@nicknisi/pi-subagents': patch
'@nicknisi/pi-video': patch
'@nicknisi/pi-workflows': patch
---

Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.
