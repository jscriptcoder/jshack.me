(async () => { let settled = 0;
  for (let i = 0; i < 100; i++) { await new Promise((resolve) => setTimeout(resolve, 250));
    const state = document.querySelector('[data-terminal-contract]')?.dataset.state;
    settled = state !== undefined && state !== 'busy' && state !== 'booting' ? settled + 1 : 0;
    if (settled >= 2) return state; }
  return 'TIMEOUT'; })()
