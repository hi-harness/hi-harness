# Paired recall measurements

Counts are questions out of 20. Time is in milliseconds. Input includes cached tokens. Each arm is priced as a standalone run in tokens.

## Retrieval and reader results

| Arm | Pool complete | Top 3 | Top 5 | Top 10 | Correct | Mean candidates | Multi-chunk groups | Mean chars |
| --- | ------------- | ----- | ----- | ------ | ------- | --------------- | ------------------ | ---------- |
| A   | 20            | 15    | 15    | 15     | 15      | 23.85           | 0                  | 23867      |
| B   | 20            | 16    | 16    | 16     | 17      | 24.55           | 0                  | 23867      |
| C   | 20            | 18    | 18    | 18     | 19      | 28.05           | 15                 | 23930      |
| D   | 19            | 16    | 17    | 17     | 16      | 27.55           | 32                 | 22889      |
| E   | 19            | 17    | 17    | 17     | 18      | 27.55           | 32                 | 23590      |
| R   | 20            | 17    | 17    | 17     | 17      | 22.15           | 0                  | 23839      |
| M   | 20            | 16    | 16    | 16     | 17      | 24.55           | 0                  | 23867      |
| G   | 20            | 19    | 19    | 19     | 18      | 20.9            | 20                 | 23707      |
| MG  | 19            | 17    | 17    | 17     | 17      | 23.25           | 20                 | 23781      |

## Paired changes

Wins and losses compare the second arm with the first.

| Comparison | Top 5 wins | Top 5 losses | Answer wins | Answer losses | Net answers |
| ---------- | ---------- | ------------ | ----------- | ------------- | ----------- |
| A → B      | 1          | 0            | 2           | 0             | 2           |
| B → C      | 2          | 0            | 2           | 0             | 2           |
| B → D      | 1          | 0            | 1           | 2             | -1          |
| C → D      | 0          | 1            | 0           | 3             | -3          |
| D → E      | 0          | 0            | 2           | 0             | 2           |
| R → M      | 0          | 1            | 1           | 1             | 0           |
| R → G      | 2          | 0            | 1           | 0             | 1           |
| R → MG     | 1          | 1            | 2           | 2             | 0           |
| M → MG     | 1          | 0            | 1           | 1             | 0           |
| G → MG     | 0          | 2            | 1           | 2             | -1          |

## Mean cost per query

Recall includes local search and ranking. The separate reader and judge do not participate in retrieval. P50 and P95 sum observed local and model times per query before computing the percentile.

| Arm | Search ms | Rank input | Cached | Rank output | P50 recall ms | P95 recall ms | Reader input | Reader output |
| --- | --------- | ---------- | ------ | ----------- | ------------- | ------------- | ------------ | ------------- |
| A   | 119       | 18310      | 6771   | 12          | 4584          | 6811          | 12830        | 32            |
| B   | 87        | 19129      | 6246   | 13          | 4611          | 7124          | 12797        | 33            |
| C   | 94        | 18240      | 6259   | 18          | 4389          | 6986          | 12876        | 36            |
| D   | 97        | 18061      | 6579   | 12          | 4552          | 5580          | 12792        | 33            |
| E   | 97        | 19268      | 8096   | 13          | 4532          | 7321          | 12830        | 35            |
| R   | 169       | 18159      | 9190   | 11          | 4193          | 5571          | 12955        | 34            |
| M   | 226       | 19129      | 6246   | 13          | 4779          | 7173          | 12797        | 33            |
| G   | 220       | 18059      | 8557   | 12          | 4377          | 5490          | 13073        | 34            |
| MG  | 306       | 18179      | 9485   | 12          | 4481          | 5651          | 12946        | 34            |

## Build cost across 20 stores

Historical raw and memory builds each include ingest. G and MG add the same new graph to those respective bases. Times sum service durations and are not parallel wall time. Local embedding tokens are not LLM calls.

| Arm | LLM calls | Input   | Cached  | Output | Build seconds |
| --- | --------- | ------- | ------- | ------ | ------------- |
| R   | 0         | 0       | 0       | 0      | 2386.05       |
| M   | 151       | 4947890 | 251008  | 568272 | 20518.67      |
| G   | 90        | 3858719 | 842496  | 73824  | 4169.76       |
| MG  | 241       | 8806609 | 1093504 | 642096 | 22302.38      |

Raw embedding text tokens 2515765. Raw plus generated embedding text tokens 2654469. New graph facts 2108 from 10036 raw chunks. New graph embedding time 16977 ms.

Historical generated documents 1760. Failed generation groups 1. Failed raw jobs 0.

Historical graph over generated notes for route C–E only. Recorded calls 1772, estimated input tokens 2227906, ready documents 1026, failed jobs 734. Output tokens unavailable.

Distinct successful-run request keys including graph extraction, ranking, reading and grading 373. Recorded calls including captured retries 385, input 8514733, cached 3384320, output 79958. Excludes setup probes, historical builds and any unmetered failures.

## Judge sensitivity

The main score grades unique answers across all nine arms in a single blind comparison per question. The split score uses separate comparisons within each experiment.

| Arm | Joint | Split | Changed verdicts |
| --- | ----- | ----- | ---------------- |
| A   | 15    | 14    | 1                |
| B   | 17    | 17    | 0                |
| C   | 19    | 19    | 0                |
| D   | 16    | 16    | 0                |
| E   | 18    | 18    | 0                |
| R   | 17    | 18    | 1                |
| M   | 17    | 16    | 1                |
| G   | 18    | 19    | 1                |
| MG  | 17    | 16    | 1                |
