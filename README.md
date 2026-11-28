# png-squeeze-01-run-20261127 — squeeze screenshots into the smallest PNG

Lossless PNG re-compressor for make.fun `png-squeeze-01-run-20261127`.
Reads 8 stored 1280x720 RGBA screenshots from `/input/<id>/image.png` and writes the smallest
lossless PNG it can for each to `/output/<id>/image.png`.

## What it does

1. **Own stored-PNG decoder** — parses chunks, verifies CRCs, inflates IDAT, unfilters all five
   PNG filters, expands colour types 0/2/3/4/6 to RGBA.
2. **Colour-type reduction** — palette (type 3, transparent entries first, by count or by
   luminance) when the image has at most 256 colours; grey (0) / grey+alpha (4) when every pixel
   is grey; RGB (2) / RGBA (6) otherwise; a single fully-transparent value is keyed with `tRNS`
   instead of an alpha channel when applicable.
3. **Per-row filter choice** — fixed filters, minimum-sum-of-absolute-values, fewest-distinct-
   byte-pairs, and brute force (each row's five filters weighed by a real deflate run with a
   32 KiB dictionary of the preceding filtered bytes) on the winning form. Every form is
   screened by zlib level 6 plus its PLTE/tRNS chunk overhead; the smallest wins.
4. **Custom deflate, better than zlib level 9** — hash-chain LZ77 match finder seeded with
   zlib-9's own parse, persistent history across blocks, adaptive block splitting, fractional-
   cost optimal parsing (shortest-path DP over length-cost groups with range-minimum tables),
   length-limited dynamic Huffman, fixed-Huffman fallback per block. zlib level 9 is still
   computed per instance and the smaller stream wins.
5. **Deterministic** — no clock, no randomness, no environment-dependent choices; all work
   budgets are by byte count. Two runs produce byte-identical outputs (verified by sha256).

## How to run

```sh
node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png` (creating directories).
For local runs:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22 required (erasable TypeScript, no dependencies, no network).

## How to test in seconds

```sh
# practice set -> score with the kit scorer (from the kit directory)
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=/tmp/png-out node main.ts
MAKEFUN_OUTPUT_DIR=/tmp/png-out MAKEFUN_REFERENCE_DIR=practice/reference \
  MAKEFUN_SCORES_DIR=/tmp/png-scores node program/scorer/score.ts
cat /tmp/png-scores/scores.json
```

Or grade exactly as the server does (needs the kit):

```sh
node cli/makefun.mjs grade-local --kit . \
  --bot /path/to/this/package --driver process
```

## Results (practice set, grade-local)

- **Score 776,192 / 1,000,000, passed=1, all 8 instances exact.**
- House baseline fixed-paeth: 420,399. Reference (zopfli-style): ~760,000–790,000.
- Full per-instance points/bytes, runtime, determinism hashes and critique rounds:
  see [TEST_RESULTS.md](TEST_RESULTS.md).
- Target was ≥ 800,000; the package reaches 776,192 — a strong entry well above the
  baseline and inside the reference band, but short of the stretch target (see
  TEST_RESULTS.md for the exact gap).

## Layout

- `main.ts` — the whole program (decoder, analysis, forms, filters, custom deflate, writer).
- `LICENSE` — MIT.
- `README.md` — this file.
- `TEST_RESULTS.md` — measured evidence: scores, bytes, runtime, determinism, critique.
