# Raw retrieval diagnostics

Each cell has 20 timelines, 320 answerable queries and 360 timed searches. Full coverage requires every designated source in the first five results. Times are milliseconds on a shared host.

<!-- prettier-ignore -->
|Component|Events|Full coverage|Median build|Median search|p95 search|
|---|---:|---:|---:|---:|---:|
|hh|30|318/320 (99.4%)|1232.1|8.94|21.86|
|hh|200|282/320 (88.1%)|2823.6|24.89|42.61|
|hh|1000|280/320 (87.5%)|12091.5|108.90|210.05|
|mem0|30|320/320 (100.0%)|1868.1|42.97|86.81|
|mem0|200|308/320 (96.2%)|11333.7|43.61|74.97|
|mem0|1000|296/320 (92.5%)|50335.6|50.04|104.02|
|linger|30|304/320 (95.0%)|87.8|0.22|0.57|
|linger|200|280/320 (87.5%)|75.0|1.53|3.03|
|linger|1000|280/320 (87.5%)|78.2|7.97|13.48|

## Reader and judge (pilot)

The judge sees no engine name. Citation equality is a separate mechanical check. A correct update can cite only the latest event and miss this stricter check.

<!-- prettier-ignore -->
|User|Task|Tier|Trial|Arm|Judge pass|Exact source set|
|---|---|---|---|---|---|---|
|0|0|1000|1|empty|no|no|
|0|0|1000|1|hh|no|no|
|0|0|1000|1|linger|no|no|
|0|0|1000|1|mem0|no|no|
|0|0|1000|1|oracle|yes|no|
|1|4|1000|1|empty|no|no|
|1|4|1000|1|hh|yes|yes|
|1|4|1000|1|linger|yes|yes|
|1|4|1000|1|mem0|no|yes|
|1|4|1000|1|oracle|yes|yes|
|2|17|1000|1|empty|yes|yes|
|2|17|1000|1|hh|yes|yes|
|2|17|1000|1|linger|yes|yes|
|2|17|1000|1|mem0|yes|yes|
|2|17|1000|1|oracle|yes|yes|

## Model usage

Missing usage is excluded from token sums. Elapsed time includes failed calls.

<!-- prettier-ignore -->
|Stage|Calls|With usage|Input tokens|Cached input|Output tokens|Total call seconds|
|---|---:|---:|---:|---:|---:|---:|
|reader|15|15|192059|40704|254|292.75|
|judge|15|15|190922|42880|378|284.0|
|previousReader|2|0|0|0|0|95.13|

## Full coverage by task

Each task has 20 instances per tier. Task numbers follow corpus.py.

<!-- prettier-ignore -->
|Task|hh 30|hh 200|hh 1000|mem0 30|mem0 200|mem0 1000|linger 30|linger 200|linger 1000|
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
|0|19|1|0|20|13|9|6|0|0|
|1|20|20|20|20|20|20|20|20|20|
|2|19|1|0|20|18|17|18|0|0|
|3|20|20|20|20|20|20|20|20|20|
|4|20|20|20|20|20|20|20|20|20|
|5|20|20|20|20|20|20|20|20|20|
|6|20|20|20|20|20|20|20|20|20|
|7|20|20|20|20|20|20|20|20|20|
|8|20|20|20|20|19|17|20|20|20|
|9|20|20|20|20|20|20|20|20|20|
|10|20|20|20|20|20|20|20|20|20|
|11|20|20|20|20|20|20|20|20|20|
|12|20|20|20|20|20|17|20|20|20|
|13|20|20|20|20|18|16|20|20|20|
|14|20|20|20|20|20|20|20|20|20|
|15|20|20|20|20|20|20|20|20|20|

## Decisive source in the first five

Each count is out of 20. The latest budget alone resolves task 0. The user's own role alone resolves task 2.

<!-- prettier-ignore -->
|Component|Events|Latest budget|Own role|
|---|---:|---:|---:|
|hh|30|19|20|
|hh|200|1|5|
|hh|1000|0|2|
|mem0|30|20|20|
|mem0|200|13|20|
|mem0|1000|9|20|
|linger|30|6|18|
|linger|200|0|0|
|linger|1000|0|0|
