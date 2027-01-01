import type { ChatMessage } from '@hi-harness/contracts';

export function taskConfirmationDisplay(message: {
  role: string;
  sourceRef?: string;
  text: string;
}): ChatMessage['taskConfirmation'] {
  if (message.role !== 'system' || !message.sourceRef?.startsWith('task-confirmation:'))
    return undefined;
  // The saved prompt envelope carries a one-line JSON receipt. Leave other versions
  // and malformed receipts to the original display text without modifying the message.
  const receiptLine = message.text.split('\n', 3)[1];
  if (!receiptLine) return undefined;
  try {
    const receipt: unknown = JSON.parse(receiptLine);
    if (typeof receipt !== 'object' || receipt === null) return undefined;
    const { taskId, taskTitle, confirmationId, decision, feedback } = receipt as Record<
      string,
      unknown
    >;
    if (
      typeof taskId !== 'string' ||
      message.sourceRef !== 'task-confirmation:' + taskId ||
      typeof confirmationId !== 'string' ||
      typeof taskTitle !== 'string' ||
      typeof feedback !== 'string' ||
      (decision !== 'approve' && decision !== 'revise')
    )
      return undefined;
    return { taskTitle, decision, feedback };
  } catch {
    return undefined;
  }
}
