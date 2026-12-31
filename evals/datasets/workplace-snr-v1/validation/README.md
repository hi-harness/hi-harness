# Can the three memory systems answer from 30 messages?

One synthetic user sent 30 short Chinese messages. We asked each system the same 18 questions. Sixteen have an answer in the messages. Two require saying that the record is insufficient. There are no added distractors at this tier.

| System     | Strict pass rate | Answerable | Correct abstentions | Passes in each round (out of 18) |
| ---------- | ---------------: | ---------: | ------------------: | -------------------------------- |
| hi-harness |          100.00% |      80/80 |               10/10 | 18, 18, 18, 18, 18               |
| Mem0       |          100.00% |      80/80 |               10/10 | 18, 18, 18, 18, 18               |
| Linger     |           94.44% |      75/80 |               10/10 | 17, 17, 17, 17, 17               |

The 90 judgments per system repeat 18 questions. Scores are close to the ceiling. This tier cannot distinguish hi-harness from Mem0 or predict resistance to distractions.

## What the systems retrieved

For the spending-limit question, the original 500,000 yuan limit was raised to 770,000 yuan. hi-harness supplied the current limit in a merged memory. Mem0 supplied both values. Linger retrieved five passages about the same project, including reviews and notifications. Neither budget message appeared. The reader could not establish the new limit. For the other 15 answerable questions, Linger retrieved every required source message.

Linger did run fact extraction. Its first two calls returned 30 Chinese facts across 28 daily windows. A language check rejected them. Two retries returned 30 more candidates and the same check rejected all of them. The stored fact count was zero, so all Linger context came from raw chunks. In an [offline replay](inspect_linger.mjs), keeping the English metadata line gave 0/30 accepted facts on each attempt. Removing only that line gave 30/30 each time. Linger compares the dominant script of the whole source window with that of the fact. The short Chinese message contains fewer letters than the English metadata. The scored run kept the [original adapter format](room.mjs). This check changes no answers and does not establish the score with facts enabled.

hi-harness built 24 active memories and indexed all 24 with 32 visible facts. Every question reached the graph channel and received candidates. That shows the graph ran. This comparison has no matched graph-off arm, so it cannot establish the graph's incremental value. The tasks share one timeline and one chat identity. They do not test transfer across users or sessions. Five rounds repeat the reader and judge on fixed evidence.

## Costs for this run

| System     | Build time |      Build model calls | Build input / output tokens | Native search p50 | Evidence ready p50 | Mean context characters |
| ---------- | ---------: | ---------------------: | --------------------------: | ----------------: | -----------------: | ----------------------: |
| hi-harness |    234.3 s | 3 organizer + 10 graph |             172,966 / 9,468 |           21.1 ms |         6,081.5 ms |                    51.5 |
| Mem0       |     48.8 s |                      3 |              59,359 / 1,423 |            9.1 ms |             9.1 ms |                   232.3 |
| Linger     |     98.8 s |  4 including 2 retries |              63,182 / 8,196 |            2.8 ms |             2.8 ms |                 1,080.7 |

The build timer covers ingestion through indexing, after initialization. Native search measures each system's search call and includes the hi-harness conversation filter. The hi-harness evidence timer also includes one Luna relevance decision per question and the Runtime context compiler. The 18 decisions consumed another 211,715 input and 1,098 output tokens. Mem0 and Linger used no model for this selection step. Their timers stop after native search. All three exclude answering and grading. Empty contexts count as zero characters. Local embedding compute is included in wall time where invoked. No separate embedding token charge was measured.

Input counts include cached tokens. The [summary](results/30/summary.json) separates cache reads, output tokens, observed usage, failed attempts and p50/p95 latency by stage. The recorder rejected 3 reader attempts and 38 judge attempts and retried them. It recorded no usage for these 41 attempts. The 578 successful calls reported 7,103,663 input tokens including 4,322,730 cached, and 46,922 output tokens. Reported usage is a lower bound. The updated recorder collects reported usage even when an earlier error disqualifies a response. These are observations of local CLI runs with variable service latency, overlapping builds and no controlled load. They do not estimate production latency or a bill.

See the [experiment settings and exact commands](REPRODUCE.md) for the adapter versions, model inputs, thresholds, score calculation and offline checks.

## What changed from the historical table

The [historical table](../README.md) used a different set of 18 questions with 66 checks, separate embedding models, the hi-harness graph disabled, an earlier organizer and Astra for answering. Here we changed those conditions together. Comparing the two percentages cannot isolate a product improvement.

The new timeline uses a 180-day sampling window. The 30 selected messages fall between January 11 and June 7. Both additional datasets preserve every earlier event and its order. The [200-message tier](stream-200.jsonl) adds 170 other workplace messages. The [1,000-message tier](stream-1000.jsonl) adds another 65 workplace messages and 735 messages about clubs. Core, workplace and club events span the same set of message lengths from 16 to 29 characters. The fixtures are synthetic and templated. The extensions were checked as data only. Neither was run.
