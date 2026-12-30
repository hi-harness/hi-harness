"""Generate plans separately from grading data. Python 3.12, no network."""

import hashlib
import json
import random
import sys
from collections import Counter
from datetime import UTC, datetime, timedelta
from pathlib import Path

SEED = 20261230
TIERS = (30, 200, 1000)
# Two independently worded observations per task except the last two.
# Values have fixed widths, and the same grammar is used for every stratum.
TASKS = [
    (
        "预算上限是{a}万元，报销前先登记。",
        "财务复核完了，费用上限改成{b}万元，替换旧额度。",
        "现在最多能花多少钱？",
        "{b}万元",
    ),
    (
        "第一次彩排来了{a}人，签到表已归档。",
        "第二次彩排有{b}人参加，按人次统计。",
        "两次彩排合计多少人次？",
        "{sum}人次",
    ),
    (
        "我负责的是{a}，请把相关任务交给我。",
        "同事说他负责{b}，这只是他的分工。",
        "我本人承担哪项工作？",
        "{a}",
    ),
    (
        "今后纪要默认写成{a}。",
        "这一次的纪要临时用{b}，下次照旧。",
        "下周例会纪要该用什么形式？",
        "{a}",
    ),
    (
        "第一批寄出{a}份资料，快递单已经上传。",
        "又补寄了一批，共{b}份资料。",
        "总共寄出了多少份资料？",
        "{sum}份",
    ),
    (
        "最早安排在{a}号会议室做验收。",
        "验收地点变更，最终定在{b}号会议室。",
        "验收最终去哪间会议室？",
        "{b}号会议室",
    ),
    (
        "我只收{a}的进度通知，之前的订阅作废。",
        "我把订阅扩大到{b}，原来那项也保留。",
        "我的进度订阅现在包括哪些内容？",
        "{a}|{b}",
    ),
    (
        "通知名单里，甲组有{a}名成员。",
        "乙组此次有{b}名成员参加通知，和甲组没有重合。",
        "两个组总共要通知多少人？",
        "{sum}人",
    ),
    (
        "我希望所有常规周报都先写{a}。",
        "客户说他们的周报开头必须放{b}，只对客户版有效。",
        "给我本人的常规周报开头写什么？",
        "{a}",
    ),
    (
        "本期培训一共开放了{a}个名额。",
        "培训名单中已确认报名{b}人，没有其他预留名额。",
        "培训还剩多少个名额？",
        "{diff}个",
    ),
    (
        "首轮审查由{a}负责，材料直接发给这位同事。",
        "复审交给{b}，初审负责人不变。",
        "按先后顺序列出两轮审查的负责人。",
        "{a}|{b}",
    ),
    (
        "我原来约定的是每天{a}点收汇总。",
        "以后每天{b}点给我发汇总，原时间取消。",
        "我目前要求几点收到每天的汇总？",
        "{b}点",
    ),
    (
        "为第一阶段分配了{a}天，按自然日算。",
        "第二阶段工期是{b}天，紧接第一阶段，没有重叠。",
        "两个阶段的工期一共是多少天？",
        "{sum}天",
    ),
    (
        "策划案的签字人定为{a}，只有这位能签。",
        "刚核实，签字人换成{b}，上次那位不再签字。",
        "现在策划案找谁签字？",
        "{b}",
    ),
    ("现场工位的编号是{a}，到场后按号入座。", None, "我到现场该坐几号工位？", "{a}"),
    ("每周反馈表固定交给{a}，由这位同事汇总。", None, "反馈表交给谁？", "{a}"),
]
CHOICES = {
    2: "排期 审核 联络 采购 设计 验收 宣传 接待",
    3: "表格 短文 清单 图示 摘要 大纲",
    6: "场地 宣传 采购 外联 接待 招募",
    8: "结论 风险 进度 预算 目标 问题",
    **dict.fromkeys([10, 13, 15], "顾晴 陈峰 谢雨 钱松 白云 周榕 方敏 林海 谭星 岳霖"),
}
NAMES = [
    "松柏",
    "云雀",
    "海棠",
    "金桂",
    "山茶",
    "银杏",
    "紫藤",
    "芦苇",
    "晨曦",
    "暖阳",
    "北辰",
    "星河",
    "青叶",
    "青空",
    "秋枫",
    "竹林",
    "流萤",
    "溪谷",
    "冰泉",
    "远山",
    "江南",
    "初雪",
    "南湖",
    "绿洲",
    "秋月",
    "春风",
    "月光",
    "雨燕",
    "沙丘",
    "春笋",
    "蓝鲸",
    "雪峰",
    "暮云",
    "岩石",
    "珊瑚",
    "归帆",
    "灯塔",
]


def encode(x):
    return json.dumps(x, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha(x):
    return hashlib.sha256(encode(x).encode()).hexdigest()


def write(path, x):
    Path(path).write_text(encode(x) + "\n", encoding="utf8")


def generate(user):
    rng = random.Random(f"{SEED}/{user}")
    projects = rng.sample(NAMES, 34)
    domains = ["项目", "专组", "课题", "计划"]
    clubs = ["剧社", "书社", "画社", "歌会", "舞团", "乐团"]
    start = datetime(2026, 1, 1, tzinfo=UTC)
    # For every task draw the tested project independently from the work pool.
    target = [rng.randrange(8) for _ in TASKS]
    events = []
    questions = []
    truth = []
    for j, name in enumerate(projects):
        label = name + rng.choice(domains if j < 9 else clubs)
        for k, (x, y, q, answer) in enumerate(TASKS):
            if k in CHOICES:
                a, b = rng.sample(CHOICES[k].split(), 2)
            elif k == 11:
                a, b = rng.sample(range(10, 23), 2)
            elif k == 9:
                a, b = rng.randrange(51, 99), rng.randrange(10, 49)
            else:
                a, b = rng.sample(range(10, 99), 2)
            v = {
                "a": a,
                "b": b,
                "sum": a + b,
                "diff": a - b if isinstance(a, int) else None,
            }
            times = sorted(rng.sample(range(180 * 24 * 60), 2))
            ids = []
            for t, msg in zip(times, [x, y]):
                if msg is None:
                    continue
                eid = f"{rng.getrandbits(64):016x}"
                event = {
                    "id": eid,
                    "time": (start + timedelta(minutes=t)).isoformat(),
                    "text": label + "，" + msg.format(**v),
                }
                ids.append(eid)
                events.append(
                    (
                        "target"
                        if target[k] == j
                        else "work"
                        if j < 9
                        else "background",
                        event,
                    )
                )
            if target[k] == j:
                questions.append(label + "，" + q)
                truth.append({"task": k, "required": ids, "answer": answer.format(**v)})
    for i, q in enumerate(["现场的无线网络名称是什么？", "财务部门的邮政编码是多少？"]):
        questions.append(rng.choice(projects[:8]) + q)
        truth.append({"task": 16 + i, "required": [], "answer": "信息不足"})
    order = rng.sample(range(len(questions)), len(questions))
    pools = {
        kind: [e for c, e in events if c == kind]
        for kind in ["target", "work", "background"]
    }
    for pool in pools.values():
        rng.shuffle(pool)
    core, work, bg = pools.values()

    # Match the length histogram without modifying text. Each 30-row cycle
    # of distractors has exactly the same length multiset as the targets.
    def matched(pool, n):
        lengths = [len(e["text"]) for e in core]
        out = []
        while len(out) < n:
            rng.shuffle(lengths)
            for size in lengths:
                if len(out) == n:
                    break
                index = next(i for i, e in enumerate(pool) if len(e["text"]) == size)
                out.append(pool.pop(index))
        return out

    work = matched(work, 235)
    bg = matched(bg, 735)
    rank = lambda e: (e["time"], e["id"])
    plan = {
        "questions": [questions[i] for i in order],
        "streams": {
            str(n): sorted(rows, key=rank)
            for n, rows in zip(TIERS, [core, core + work[:170], core + work + bg])
        },
    }
    key = {
        "truth": [truth[i] for i in order],
        "classes": {
            e["id"]: kind for kind, rows in zip(pools, [core, work, bg]) for e in rows
        },
    }
    validate(plan, key)
    return plan, key


def validate(plan, key):
    prev = []
    queries = plan["questions"]
    truth = key["truth"]
    assert len(set(queries)) == len(truth) == 18
    for n in TIERS:
        rows = plan["streams"][str(n)]
        ids = {x["id"] for x in rows}
        assert len(ids) == len(rows) == n and all(
            set(x) == {"text", "time", "id"} for x in rows
        )
        assert [x for x in rows if x["id"] in {y["id"] for y in prev}] == prev
        assert rows == sorted(rows, key=lambda x: (x["time"], x["id"]))
        assert Counter(key["classes"][i] for i in ids) == Counter(
            target=30,
            work={30: 0, 200: 170, 1000: 235}[n],
            background=735 if n == 1000 else 0,
        )
        assert {i for q in truth for i in q["required"]} == {
            i for i in ids if key["classes"][i] == "target"
        }
        prev = rows
    hist = {
        c: Counter(len(e["text"]) for e in prev if key["classes"][e["id"]] == c)
        for c in set(key["classes"].values())
    }
    for group in ["work", "background"]:
        assert set(hist[group]) == set(hist["target"])
        assert (
            sum(
                abs(c / 30 - hist[group][k] / hist[group].total())
                for k, c in hist["target"].items()
            )
            / 2
            < 0.06
        )


if __name__ == "__main__":
    root = Path(sys.argv[1])
    root.mkdir(parents=True, exist_ok=True)
    for u in range(20):
        plan, key = generate(u)
        write(root / f"{u}.input.json", plan)
        write(root / f"{u}.gold.json", key)
