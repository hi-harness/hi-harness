import type { RequestContext, NotificationProposal, NotificationReceipt } from '@hh/contracts';
export interface NotificationService {
  propose(context: RequestContext, input: NotificationProposal): Promise<NotificationReceipt>;
}
