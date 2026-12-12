/**
 * "Open the dashboard" on the welcome page (fix round 1, M9): the options page, or, when Chrome
 * refuses that, the dashboard in a new tab. Never throws.
 */
export function openDashboardWith(runtime: { openOptionsPage(): Promise<void> }, tabs: { create(o: { url: string }): Promise<unknown> }): () => Promise<void> {
  return async () => {
    try {
      await runtime.openOptionsPage();
    } catch {
      try {
        await tabs.create({ url: 'dashboard.html' });
      } catch {
        // nothing more to try
      }
    }
  };
}
