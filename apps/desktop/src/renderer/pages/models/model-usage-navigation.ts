export const modelUsagePages = ['model-usage', 'usage-details', 'background-budget'] as const;
export type ModelUsagePage = (typeof modelUsagePages)[number];
export const isModelUsagePage = (page: string): page is ModelUsagePage =>
  modelUsagePages.some((item) => item === page);
