import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { Page, Schedule } from '@hi-harness/contracts';
import type { ChatClientInstance } from '../../session/chat-coordinator';

export async function loadSchedulePage(
  client: Pick<ChatClientInstance, 'schedules'>,
  goalId?: string,
  previous?: Page<Schedule>,
): Promise<Page<Schedule>> {
  const page = await client.schedules(previous?.nextCursor, goalId);
  if (!previous) return page;
  // A schedule can move across a page boundary when its status changes.
  const items = new Map(previous.items.map((item) => [item.scheduleId, item]));
  for (const item of page.items) items.set(item.scheduleId, item);
  return { ...page, items: [...items.values()] };
}

// An undefined goal selects all schedules. A null goal means the list isn't open.
export function useSchedulePages(client: ChatClientInstance | null, goalId?: string | null) {
  const [page, setPage] = useState<Page<Schedule>>();
  const [pending, setPending] = useState<'initial' | 'refresh' | 'more' | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);

  const load = useCallback(
    async (mode: 'initial' | 'refresh' | 'more', previous?: Page<Schedule>) => {
      if (goalId === null) return;
      if (!client) {
        setFailed(true);
        return;
      }
      const id = ++request.current;
      setFailed(false);
      setPending(mode);
      try {
        const next = await loadSchedulePage(client, goalId, previous);
        if (id === request.current) setPage(next);
      } catch {
        if (id === request.current) setFailed(true);
      } finally {
        if (id === request.current) setPending(null);
      }
    },
    [client, goalId],
  );

  useLayoutEffect(() => {
    setPage(undefined);
    setPending(null);
    setFailed(false);
    void load('initial');
    return () => {
      request.current++;
    };
  }, [load]);

  return {
    page,
    pending,
    failed,
    refresh: () => void load('refresh'),
    loadMore: () => {
      if (!pending && page?.nextCursor) void load('more', page);
    },
  };
}
