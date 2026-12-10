---
'@nicknisi/pi-shared': minor
'@nicknisi/pi-answer': minor
'@nicknisi/pi-heads-up': minor
'@nicknisi/pi-session-name': minor
---

Add shared classifier configuration and presets (`jev`, `clef`, `clef-flash`, `clef-omni`) so extensions using classifiers can switch between Jev and Clef from one place.

- `@nicknisi/pi-shared`: export `CLASSIFIER_PRESETS`, `ClassifierPreset`, `classifierConfigPath`, `resolveClassifierSpecs`, and `loadClassifierConfig`, reading `~/.pi/agent/configs/classifier.json` (`{ "preset": "clef" }` or `{ "models": [...] }`) with Jev kept as the default.
- `@nicknisi/pi-answer`, `@nicknisi/pi-heads-up`, `@nicknisi/pi-session-name`: inherit `~/.pi/agent/configs/classifier.json` when `hintModels` / `gateModels` / `renameModels` is omitted, and accept preset names in per-extension overrides.
