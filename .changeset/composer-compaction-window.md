---
'@nicknisi/pi-composer': patch
---

Scale the `context` meter, `nearFull` state, and `show: "tokens"` ceiling against Pi's effective auto-compaction threshold (`contextWindow - reserveTokens`, respecting `compaction.modelOverrides` and `compaction.enabled`). When a 1M model is configured to auto-compact at 400K, the meter now counts down to 0% at 400K instead of staying green at 60%.
