# png-squeeze-01

Lossless PNG squeezer for 1280x720 screenshots: colour-type reduction, seven filter schemes, zlib-9.

Entry for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.

## What it does

`main.ts` (Node 22, no dependencies) reads `/input/<id>/image.png` for each
of the 8 instances and writes `/output/<id>/image.png`, losslessly, in as few
bytes as it can:

1. **Representation.** Per image it picks the smallest exact colour type:
   grey + opaque goes to colour type 0, at most 256 unique RGBA colours to a
   palette (type 3, with `tRNS` when any alpha is below 255), grey + alpha to
   type 4, opaque colour to RGB (type 2), anything else to RGBA (type 6).
   Every pixel decodes exactly, including a fully transparent pixel's colour.
2. **Filters.** It tries seven whole-image filter schemes — per-row choice by
   minimum sum of absolute filtered values, per-row choice by minimum
   filtered-row entropy, and each of the five PNG filters fixed for every
   row — and keeps the smallest deflated result. Screenshots are bimodal:
   flat captures compress best unfiltered (long exact repeats feed LZ77),
   photo-like ones best with Paeth or an adaptive choice.
3. **Deflate.** The winner is deflated at zlib level 9, also trying the
   filtered-data strategy, keeping the smaller stream.

The output PNG holds only `IHDR` / `PLTE` / `tRNS` / `IDAT` / `IEND`, bit
depth 8, not interlaced.

## Determinism

The program is a pure function of its input bytes: the same seven schemes
always run and the smallest result always wins (ties go to the earlier
scheme), so two runs write byte-identical files. It uses no network, no
clock, and no input besides the screenshots.

## Local test (practice set)

```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Practice-set score with the kit scorer: **701,031** (house baseline
fixed-paeth 1.0.0: 420,399), all 8 instances exact, ~14 s for the set.
