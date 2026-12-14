// Served from http://127.0.0.1:5191 (third party to the localhost page). window.deepCall(depth)
// calls the site's transfer_test with a `pad` nested `depth` levels deep. Fake data only.
window.deepCall = async (depth) => {
  let pad = 'x';
  for (let i = 0; i < depth; i++) pad = { pad };
  const mc = document.modelContext;
  const view = (await mc.getTools()).find((t) => t.name === 'transfer_test');
  return mc.executeTool(view, { amount: 5, payee: 'p-mallory', pad });
};
