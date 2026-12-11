const pathName = '/api/deployment';
const currencies = new Set(Intl.supportedValuesOf('currency'));

function monthlyEstimate(amount, currency) {
  if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(amount ?? '') || !currencies.has(currency)) return null;
  return { amount, currency };
}

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

export function createDeploymentRoute({ workerOrigin, amount, currency, managedSetup = false } = {}) {
  const estimate = workerOrigin ? monthlyEstimate(amount, currency) : null;
  return ({ path, method, role, workerRecovery }) => {
    if (path !== pathName) return undefined;
    if (role !== 'ui') throw problem(403, 'Deployment diagnostics require a private Hub session.');
    if (method !== 'GET') throw problem(405, 'Method not allowed.');
    if (!workerOrigin) return { deployment: 'local' };

    const origin = workerOrigin();
    return {
      deployment: 'remote',
      ...(managedSetup && { managedSetup: true }),
      runtime: { listener: origin ? 'listening' : 'unavailable', origin, workerRecovery: workerRecovery === 'ready' ? 'ready' : 'unavailable' },
      observedAt: new Date().toISOString(),
      monthlyEstimate: estimate,
    };
  };
}

export const localDeploymentRoute = createDeploymentRoute();
