# @nicknisi/pi-model-switch

## 0.3.4

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.

## 0.3.3

### Patch Changes

- d751983: Support pi 1.6.0, where component `render()` returns a cached `readonly string[]`.

## 0.3.2

### Patch Changes

- 6bfdb8e: The model picker now warns instead of silently doing nothing in RPC mode, resolves model credentials concurrently so it opens faster, supports PageUp/PageDown, and no longer resets the highlight on keys that don't change the search. README now accurately describes the cross-section substring search.

## 0.3.1

### Patch Changes

- e434bdb: Ship `CHANGELOG.md` in the npm package so pi 1.5 can show what changed under "Extension Updates" after `pi update`.

## 0.3.0

### Minor Changes

- 43a07d6: Add `/model-switch add` and `/model-switch add-current` to save models to a chosen section without editing JSON. Preserve existing config data and skip duplicates within each section.

## 0.2.1

### Patch Changes

- ddbad8d: Fix picker filtering: typing a model name (e.g. "claude" or "kimi") now matches anywhere in the provider/modelId string and searches across all sections, instead of prefix-matching only within the active section

## 0.2.0

### Minor Changes

- 547da44: Add machine-local preferred model switching and a fuzzy section-aware picker with configurable shortcuts.
