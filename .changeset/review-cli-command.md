---
'@nicknisi/pi-review': minor
---

Three ways to run a review. `/review [base]` in a pi session puts the score and findings in the transcript. `pi-review` on the command line reviews a branch from git for scripts and CI, with `--state` to review only what moved since the last run, `--comment` for a pull request comment, `--json`, and `--min-score` for the exit code. Both run their sessions through `pi -p` with read-only tools and none of the repository's or the user's extensions. The core also gains `toText()` and `toComment()`: the comment starts with `Confidence Score: N/5` and the reviewed commit, and escapes model-written text.
