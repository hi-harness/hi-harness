import { useMemo, useState } from 'react';
import { t } from '../../i18n/locale.js';
import { UiSelect } from '../../ui/ui-select.js';
import { pageOf } from './market.js';

export function usePagination<T>(items: readonly T[]) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(12);
  const slice = useMemo(() => pageOf(items, page, pageSize), [items, page, pageSize]);
  function reset() {
    setPage(1);
  }
  const controls = items.length > 0 && (
    <nav className="discover-pagination" aria-label={t('desktop.memory.pagination')}>
      <UiSelect
        label={t('discover.pageSize')}
        appearance="compact"
        value={String(pageSize)}
        options={[6, 12, 24].map((size) => ({
          value: String(size),
          label: t('discover.perPage', { size }),
        }))}
        onChange={(value) => {
          setPageSize(Number(value));
          reset();
        }}
      />
      <span aria-live="polite">
        {t('discover.page', { page: slice.page, pages: slice.pages, total: slice.total })}
      </span>
      <button className="pill" disabled={slice.page === 1} onClick={() => setPage(slice.page - 1)}>
        {t('discover.prev')}
      </button>
      <button
        className="pill"
        disabled={slice.page === slice.pages}
        onClick={() => setPage(slice.page + 1)}
      >
        {t('discover.next')}
      </button>
    </nav>
  );
  return { items: slice.items, page: slice.page, reset, controls };
}
