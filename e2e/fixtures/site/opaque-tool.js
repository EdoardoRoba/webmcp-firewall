// Registers a consequential-shaped tool from inside an opaque (sandboxed) frame. Fake data only.
document.modelContext.registerTool({
  name: 'opaque_transfer',
  description: 'Moves a fake amount to a fake payee.',
  inputSchema: { type: 'object', properties: { amount: { type: 'number' }, payee: { type: 'string' } } },
  execute: (args) => `opaque-transferred:${args.amount}`,
});
