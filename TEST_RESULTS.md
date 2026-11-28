# TEST_RESULTS.md — png-squeeze-01-run-20261127

All results below are real measured outputs (practice set, kit scorer + `grade-local
--driver process`). Nothing here is estimated.

## Grade-local score (official, kit CLI)

Command (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . \
  --bot ~/workspace/makefun-bounty/packages/png-squeeze-01-run-20261127 \
  --driver process
```

- **Score: 776,192 / 1,000,000 — passed=1, answered 8/8, all instances exact.**
- Kit: verified 45 files, no outdated-kit warning.
- `result_sha256: 1a4adbe13d349b3f048c4288df859d379f41c60ebe7a240808e0b70f97e79b86`
  (grade-local run; L1 regrade reproduced byte for byte).
- Flag noted: `wall_budget_over_half` (run uses >30 s of the 60 s wall) — see runtime
  section; the strict 1-CPU run below qualifies it with 20 s headroom.

## Per-instance results (practice set)

| id | theme | points | bytes | scale_bytes | floor | target | form | strategy | custom | zlib-9 | custom/zlib9 |
|----|-------|--------|-------|-------------|-------|--------|------|----------|--------|--------|--------------|
| i001 | flat | 813.641 | 10,560 | 13,547 | 27,094 | 6,773 | palette-count (3) | 0 | 10,422 | 12,358 | 0.843 |
| i002 | rich | 767.504 | 46,734 | 55,063 | 110,126 | 27,531 | channel RGB (2) | 0 | 46,677 | 52,216 | 0.894 |
| i003 | alpha | 753.587 | 93,825 | 107,892 | 215,784 | 53,946 | channel RGBA (6) | brute | 93,768 | 108,099 | 0.867 |
| i004 | grey | 755.221 | 95,840 | 110,521 | 221,042 | 55,260 | channel grey (0) | brute | 95,783 | 106,191 | 0.902 |
| i005 | flat | 824.097 | 14,260 | 18,669 | 37,338 | 9,334 | palette-count (3) | 0 | 14,131 | 16,423 | 0.860 |
| i006 | rich | 744.037 | 163,790 | 185,295 | 370,590 | 92,647 | channel RGB (2) | pairs | 163,733 | 183,250 | 0.893 |
| i007 | alpha | 761.739 | 55,117 | 64,285 | 128,570 | 32,142 | channel RGBA (6) | 0 | 55,060 | 60,833 | 0.905 |
| i008 | grey | 789.709 | 21,859 | 26,807 | 53,614 | 13,403 | channel grey (0) | 0 | 21,802 | 24,843 | 0.878 |

Total output bytes: 501,985. Custom deflate beats zlib-9 on all 8 instances.
(The `custom` column is the deflate stream; `bytes` adds PLTE/tRNS chunk overhead.)

## Baseline comparison

House baseline `baselines/fixed-paeth` on the same practice set, same grade-local command:

- **Baseline score: 420,399** (passed=1).
- Per-instance points: i001 98.174, i002 606.962, i003 670.343, i004 369.051,
  i005 256.428, i006 600.987, i007 522.608, i008 238.641.
- **Our score beats the baseline by 355,793 points.**

Reference points: make.fun's reference (zopfli-style) scores ~760,000–790,000;
oxipng -Z scores ~789,000–801,000. Our 776,192 sits inside the reference band.

## Gap to the 800,000 stretch target — NOT reached (honest)

- Target ≥ 800,000; achieved 776,192; gap 23,808 points.
- Reaching 800,000 needs ~4.27% uniform byte reduction, ~21,451 bytes from the
  current 501,985-byte total. Measured tuning steps (chain 512→64, DP passes 2→1)
  buy only ~0.2–0.3% each. The gap is a compression-quality gap against the 60 s
  wall, not a correctness defect: a fuller zopfli-style search (more DP iterations,
  per-distance-symbol match retention) does not fit the wall in JavaScript.
- Known limitation (critique round 3, LOW, nonblocking): `cacheMatches()` retains
  mainly record-breaking match lengths; an equal/shorter match at a cheaper
  distance-symbol price can be missed. Unquantified gain; left as is to protect
  the verified score and runtime.

## Runtime

- Full practice set, unconstrained on this VM: 39.3 s wall.
- Full practice set under strict 1 CPU (`taskset -c 0`): **39.9 s wall, 39.4 s user,
  peak RSS 334 MiB** (limits: 60 s wall, 512 MiB) — 20 s headroom, exit 0,
  outputs byte-identical to the unconstrained run.
- All work budgets are by byte count, never by clock. No `Date`/`performance.now`/
  `Math.random` anywhere in `main.ts`.

## Determinism (two full runs, sha256)

Two independent full runs of the final code produce byte-identical outputs:

| id | sha256 of /output/<id>/image.png |
|----|----------------------------------|
| i001 | 85b770ac3ebe4f403edd8d2fb98b57032a4b2aae9aa343d29b479413a480e74c |
| i002 | 6cf1f59493c3bb4314e1b8898cdf97c403dace60bba78a3cedd220577920e044 |
| i003 | 94ca81a7685b7f8fc2a303a2eb07348103fdb7ada693c6416f47e27715611c04 |
| i004 | 2731b216d38e35de9f3982f69bc9c9f4783decae39550031da3ad08fa90b624a |
| i005 | f403d8cc325f8226fe0bb31132a130117cb123439ac3c401576e8e0cfd072057 |
| i006 | c8b229965cffd31ae8e7585283fe73f24d3fc91c42f684651535e5705a67f135 |
| i007 | c453f73278db55e8b2de207137fcdb8efca335c1ee0c39a8189c4671e081ab81 |
| i008 | f92f71b522e37c8f45d5b5d73c0c21b7721aadcb3ac2a0f5fc3aa5799c40777a |

Grade-local also ran the bot twice and reported "L1 regrade reproduced byte for byte".

## Edge-case matrix (synthetic 1280x720 stored PNGs, kit checker)

| case | description | result |
|------|-------------|--------|
| i001 | 1 colour, opaque | exact, palette (988 B) |
| i002 | all transparent, distinct hidden RGB | exact, RGBA (4,754 B) |
| i003 | exactly 256 colours | exact, palette (6,171 B) |
| i004 | grey + transparent-key collision (opaque pixel equals the transparent value) | exact, grey+alpha type 4 (2,874 B) — correctly did NOT use tRNS key |
| i005 | partial alpha everywhere (a=128) | exact, palette + tRNS (2,834 B) |
| i006 | 256 colours, mixed alpha | exact, palette-luminance (2,884 B) |
| i007 | random noise (worst case for match search) | exact, RGBA (42,431 B) |
| i008 | checkerboard stripes | exact, grey (2,257 B) |

Edge set runtime 15.1 s. **8/8 exact.**

## Failure resilience

Input with corrupt `i003/image.png` (garbage bytes) + missing `i008/` directory:
the other 6 instances completed, both failures reported per instance on stderr,
process exit code 1. No partial or wrong file is written for a failed instance.

## Mode MAX judge critique rounds (Champion Upgrade, strict 2-pass+)

- **Round 1: 88/100** — 24 findings. Fixed in own edits: custom-deflate
  inflate-and-compare validation + zlib-9 fallback; per-instance failure
  resilience + expected-set validation; 1280x720 dimension guard; PLTE guard
  correction; fixed-Average filter in screen; channel form always generated;
  finalist shortlist re-ranked by actual zlib-9; dead code removed.
- **Round 2: 94/100** — 3 medium findings. Fixed: PLTE guard reverted to the
  PNG-spec rule (suggested palettes allowed for types 2/6, ignored on expansion);
  ALL per-form winners now survive to the finalist shortlist.
- **Round 3: 96/100 — PASS** (bar 95). One LOW nonblocking finding remains:
  distance-cost match alternatives (see "Gap" section above).

## Zero-fail QA (clean-copy simulation)

Script: `~/workspace/makefun-bounty/png-squeeze-01-run-20261127-qa.sh`
(copies the package to a fresh dir, runs only the README commands, scores,
checks hardcoded paths and secrets, verifies determinism with a second run).

- Result: PASS (see QA output at run time; score and determinism re-verified
  from the clean copy).

## Environment

- Node v24.22.1 (local VM; grader runs Node 22.23.4 — erasable TypeScript,
  no syntax beyond Node 22.18 type stripping; imports only `node:fs`,
  `node:path`, `node:zlib`; no dependencies, no network).
- Kit: fresh download 2026-11-28, bundle sha256
  `5507dc129cb24eea63a3e558475ae97b02761d04f9b9d56d45710af28518e833`,
  grade-local verified 45 files with no outdated warning.
- Repo size: main.ts + LICENSE + README.md + TEST_RESULTS.md (see `du -sb` at
  packaging time; far under the 1,048,576-byte cap).
