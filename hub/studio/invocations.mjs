export const invocationEvidenceVersion = 1;
export const maxInvocationIndex = 49;

// Studio graphs are acyclic. Multiple incoming edges can schedule a node more
// than once, and each of those invocations can schedule its descendants again.
export function possibleRepeatedInvocations(workflow) {
  const connections = workflow?.connections ?? {};
  const destinations = name => connections[name]?.main?.flatMap(group => group ?? []).map(edge => edge.node) ?? [];
  const incoming = new Map();
  const repeated = new Set();
  for (const name of Object.keys(connections)) {
    for (const node of destinations(name)) {
      const count = (incoming.get(node) ?? 0) + 1;
      incoming.set(node, count);
      if (count === 2) repeated.add(node);
    }
  }
  for (const name of repeated) {
    for (const node of destinations(name)) repeated.add(node);
  }
  return repeated;
}

export function hasInvocationSensitiveChecks(draft) {
  const repeated = possibleRepeatedInvocations(draft?.workflow);
  return draft?.checks?.some(check => check.invocation !== undefined || repeated.has(check.node)) ?? false;
}

export function needsInvocationRetest(draft, test) {
  return test?.passed === true && test.revision === draft?.revision &&
    test.invocationEvidenceVersion !== invocationEvidenceVersion && hasInvocationSensitiveChecks(draft);
}
