// Another website's script on the page (served from the third-party origin): it lists the tools on
// its own, from its own toolchange listener, so no frame of the page's origin is on its stack.
(() => {
  const mc = document.modelContext;
  const render = async () => {
    const tools = await mc.getTools();
    document.getElementById('third-names').textContent = tools.map((t) => t.name).sort().join(',');
  };
  mc.addEventListener('toolchange', () => void render());
  void render();
})();
