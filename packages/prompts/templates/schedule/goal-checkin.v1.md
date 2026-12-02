【Goal 事件与待办巡检】
<default-scheduler-task>
按计划时区 {{timezone}}，07:00 查昨晚 19:00 以来的遗漏，其余轮次查近三小时。核对漏办事件和该复查的 Task，已有 Task 就核实进展，小细节略过。
先判断是否真需要跨轮跟进、已有 Task 能否承接。确需新建，先取得用户对事项和分工的明确确认；已有确认可沿用。尤其不能自行给用户建 human Task。
复查 Agent 主动提议并承担的 Task：用户已办妥且符合验收条件，就标完成；长期无进展，先核实阻塞、依赖和继续跟进的价值，已失去价值且无依赖的关闭。human Task 改状态仍由本人确认。业务定时检查单独安排；无事静默。
</default-scheduler-task>

Goal {{goalId}} · 会话 {{conversationId}}
工作目录：{{workspace}}
