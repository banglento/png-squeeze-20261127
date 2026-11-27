# png-squeeze

An entry for the make.fun competition **png-squeeze-01-run-20261127**
("Squeeze screenshots into the smallest PNG", prize pool **$100**, 50 places).

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/banglento/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/banglento/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Competition page: https://make.fun

## What it does

`main.ts` (Node 22, standard library only) reads every screenshot in
`/input/<id>/image.png` (1280x720, RGBA) and writes the same image back as a
much smaller PNG at `/output/<id>/image.png` — losslessly: every pixel's red,
green, blue and alpha decode exactly, including the colour of fully
transparent pixels.

## Approach

For each screenshot the program first analyses the pixel array in one pass
(distinct-colour count with an early exit above 256, an all-grey test, and an
alpha-opacity test), then builds the cheapest representation the PNG format
allows for that image:

- **Palette (colour type 3)** when the image holds at most 256 distinct RGBA
  colours, with a `tRNS` chunk when any alpha is below 255. Two palette
  orderings are tried — by descending frequency and by first occurrence.
- **Grey (type 0)** for all-grey opaque images, **grey+alpha (type 4)** for
  all-grey images with transparency.
- **RGB (type 2)** for opaque full-colour images, **RGBA (type 6)** when
  alpha varies.

Each candidate byte stream is filtered row by row: every row tries the five
PNG filters and keeps the winner under two cost heuristics (a signed-magnitude
sum, and a histogram-based estimate). The filtered streams are deflated with
zlib at level 9, the winning stream is also retried with the filtered
strategy, and the smallest complete PNG wins. Every choice is a pure function
of the pixels — the program never reads the clock — so two runs produce
byte-identical output.

## Practice results

On the kit's practice set the entry scores **684,636 / 1,000,000** with all
8 instances answered exactly, against the house baseline's (fixed-paeth
1.0.0) 420,399. Per-instance output bytes vs the baseline:

| instance | this entry | baseline |
|----------|-----------:|---------:|
| i001 | 13,257 | 25,099 |
| i002 | 52,368 | 59,994 |
| i003 | 106,935 | 107,297 |
| i004 | 114,223 | 159,860 |
| i005 | 16,915 | 30,157 |
| i006 | 179,219 | 203,550 |
| i007 | 61,206 | 78,176 |
| i008 | 26,932 | 44,018 |

One full run over the 8 practice screenshots takes about 10 seconds
(the limit is 60), and two runs were verified byte-identical.
