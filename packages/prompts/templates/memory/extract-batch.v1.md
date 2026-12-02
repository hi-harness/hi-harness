按共用规则分别抽取下方批次中的每条资料。单条规则中的 JSON 形状用于每条资料的结果；整个回复使用文末的批次格式。

{{rules}}

## 批次格式

输入包含 documents 数组，每个对象的 id 是批次内的资料编号。只返回一个 JSON 对象 `{"documents":[{"id":"d1","entities":[],"facts":[]}]}`。

- 各资料独立处理。只使用本条 sourceLines 和对应 knownEntities，实体 id、k 引用、evidenceRanges 行号与 causes 下标都仅在本条资料内有效。不能借用其他资料的名字、事实或证据。
- 每个输入 id 原样返回一次，即使没有可抽取的事实也返回该 id 和两个空数组。不能新增、遗漏或重复 id。

资料批次 JSON：
{{source}}
