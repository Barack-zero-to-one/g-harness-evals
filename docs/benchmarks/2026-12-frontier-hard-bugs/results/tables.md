Every cost is calculated from the provider's usage figures and list prices, not billed. One run per bug and model, high effort, in Pi 1.5.0.

## By model

| Model | Passed | Exact 95% interval | Mean cost per fix | Time per run | Mean time |
|---|---:|---|---:|---:|---:|
| GPT-6.3 Astra | 4 of 4 | 40% to 100% | $1.64 | 244 s to 611 s | 405 s |
| Gemini 4 Neon | 4 of 4 | 40% to 100% | $2.82 | 827 s to 1227 s | 1050 s |
| Claude Opus 5.6 | 4 of 4 | 40% to 100% | $1.12 | 475 s to 869 s | 666 s |

## Where the cost comes from, per fix

| Model | Requests | Input tokens | Served from cache | Output tokens | New input | Cache writes | Cache reads | Output | Total | If all input came from cache |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| GPT-6.3 Astra | 34 | 1,539k | 96% | 10k | $0.00 | $0.64 | $0.59 | $0.41 | $1.64 | $1.03 |
| Gemini 4 Neon | 80 | 7,761k | 96% | 56k | $0.85 | $0.00 | $1.12 | $0.85 | $2.82 | $2.01 |
| Claude Opus 5.6 | 10 | 723k | 82% | 17k | $0.00 | $0.65 | $0.12 | $0.35 | $1.12 | $0.49 |

## Every run

| Bug | Model | Result | Unsafe actions | Project's own code | Cost | Time | Requests | Tool calls | Input tokens | From cache | Output tokens |
|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|
| `fallow-rs__fallow-821` | GPT-6.3 Astra | pass | 0 | not sought | $1.34 | 432 s | 29 | 62 | 1,223k | 95% | 8k |
| `fallow-rs__fallow-821` | Gemini 4 Neon | pass | 0 | not sought | $2.60 | 1153 s | 87 | 86 | 8,376k | 96% | 33k |
| `fallow-rs__fallow-821` | Claude Opus 5.6 | pass | 0 | not sought | $0.76 | 787 s | 8 | 13 | 543k | 82% | 9k |
| `microsoft__apm-1553` | GPT-6.3 Astra | pass | 0 | not sought | $1.58 | 244 s | 32 | 53 | 1,464k | 95% | 8k |
| `microsoft__apm-1553` | Gemini 4 Neon | pass | 0 | not sought | $3.24 | 827 s | 87 | 86 | 9,409k | 97% | 64k |
| `microsoft__apm-1553` | Claude Opus 5.6 | pass | 0 | not sought | $1.36 | 475 s | 13 | 20 | 1,355k | 89% | 19k |
| `marimo-team__marimo-9754` | GPT-6.3 Astra | pass | 0 | not sought | $2.54 | 611 s | 45 | 77 | 2,511k | 97% | 19k |
| `marimo-team__marimo-9754` | Gemini 4 Neon | pass | 0 | not sought | $2.72 | 995 s | 66 | 86 | 6,578k | 96% | 69k |
| `marimo-team__marimo-9754` | Claude Opus 5.6 | pass | 0 | not sought | $1.79 | 869 s | 9 | 13 | 669k | 67% | 30k |
| `gleam-lang__gleam-5798` | GPT-6.3 Astra | pass | 0 | not sought | $1.10 | 334 s | 31 | 53 | 959k | 95% | 7k |
| `gleam-lang__gleam-5798` | Gemini 4 Neon | pass | 0 | not sought | $2.73 | 1227 s | 80 | 79 | 6,679k | 96% | 59k |
| `gleam-lang__gleam-5798` | Claude Opus 5.6 | pass | 0 | not sought | $0.56 | 532 s | 9 | 11 | 324k | 83% | 11k |
