import { isDeepStrictEqual } from 'node:util';

export const httpRequestEvidenceVersion = 2;
export const maxFixtureRequests = 40;
export const readMethods = ['GET', 'HEAD', 'OPTIONS'];

// null means the URL cannot be safely rewritten while preserving its query.
export function fixtureUrlQuery(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\{}]/u.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password) return null;
  const target = value.split('#', 1)[0];
  const query = target.indexOf('?');
  return query === -1 ? '' : target.slice(query);
}

export function requestMismatch(fixtures, { requests, requestCaptureError }, expectedOrder) {
  if (requestCaptureError !== null || !Array.isArray(requests) ||
      requests.some(request => !Object.hasOwn(request, 'body') || !Object.hasOwn(request, 'query'))) {
    return requestCaptureError ?? 'The isolated HTTP request transcript was incomplete.';
  }
  for (const request of requests) {
    if (!fixtures.some(fixture => fixture.node === request.node && fixture.method === request.method)) {
      return 'The isolated runtime received an unexpected HTTP route or method.';
    }
  }
  for (const { node, method, request, requests: sequence } of fixtures) {
    const actual = requests.filter(receipt => receipt.node === node).map(({ body, query }) => ({ body, query }));
    const expected = sequence ?? (request ? [request] : null);
    if (expected === null && readMethods.includes(method)) {
      if (actual.length <= 1) continue;
      return `${node}: expected at most one isolated HTTP request, received ${actual.length}.`;
    }
    const expectedCount = expected?.length ?? 1;
    if (actual.length !== expectedCount) {
      return `${node}: expected ${expectedCount} isolated HTTP request(s), received ${actual.length}.`;
    }
    const mismatch = expected?.findIndex((entry, index) => !isDeepStrictEqual(actual[index], entry)) ?? -1;
    if (mismatch !== -1) return `${node}: isolated HTTP request ${mismatch + 1} did not match the expected body or query.`;
  }
  if (expectedOrder !== undefined && !isDeepStrictEqual(requests.map(({ node }) => node), expectedOrder)) {
    return 'Isolated HTTP requests did not arrive in the expected node order.';
  }
  return null;
}
