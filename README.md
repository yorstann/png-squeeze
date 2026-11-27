# PNG Squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/yorstann/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/yorstann/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for make.fun's **PNG Squeeze** (`png-squeeze-01-run-20261127`, $100).

`main.ts` (Node 22, standard library only) losslessly re-encodes 8 screenshots
of 1280×720 RGBA in a single 60 s run, 1 CPU, 512 MB, no network.

Approach B: an own DEFLATE encoder (LZ77 hash-chain lazy matching + optimal
parsing + dynamic Huffman) over the best filtered stream from an own PNG
encoder (per-row filter choice + zlib 9 fallback per image). Practice score
**726,894** of 1,000,000 — well above the house fixed-paeth baseline (420,399).

Run it with:

```sh
MAKEFUN_OUTPUT_DIR=out node main.ts
```
