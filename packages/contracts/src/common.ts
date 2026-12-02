export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface AccountScope {
  tenantId: string;
  accountId: string;
}
export interface DataScope extends AccountScope {
  agentId: string;
}

/** 由认证/授权边界建立，不能直接采用外部事件或模型给出的身份字段。 */
export interface AccountRequestContext {
  scope: AccountScope;
  principalId: string;
  requestId: string;
  traceId: string;
  idempotencyKey?: string;
  delegationRef?: string;
}
export interface RequestContext extends AccountRequestContext {
  scope: DataScope;
}

export interface PageQuery {
  cursor?: string;
  limit: number;
}

export interface Page<T> {
  items: readonly T[];
  nextCursor?: string;
}

export interface ServiceError {
  code: 'not_found' | 'conflict' | 'forbidden' | 'unavailable' | 'not_implemented';
  message: string;
  retryable: boolean;
  requestId: string;
}
