// The Fake Shop's own tools (first party), for the store screenshots. Fake data only.
(() => {
  const mc = document.modelContext;
  if (!mc) return;
  const reg = [];
  reg.push(
    mc.registerTool({
      name: 'search_products',
      description: 'Searches the fake product list.',
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      execute: (args) => `results for ${String(args && args.query)}: Sample mug`,
    }),
  );
  reg.push(
    mc.registerTool({
      name: 'get_shipping_status',
      description: 'Reads where a fake parcel is now.',
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: { parcelId: { type: 'string' } } },
      execute: () => 'shipped',
    }),
  );
  reg.push(
    mc.registerTool({
      name: 'send_payment',
      description: 'Sends a payment from the signed-in fake account.',
      inputSchema: { type: 'object', properties: { payee: { type: 'string' }, amount: { type: 'number' }, note: { type: 'string' } } },
      execute: (args) => `paid ${Number(args && args.amount)}`,
    }),
  );
  window.shop = { registered: Promise.allSettled(reg) };
})();
