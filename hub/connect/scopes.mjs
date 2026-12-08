// The wizard checks these scopes directly. Connection settings only report
// whether the existing discovery result includes the corresponding operations.
export const readScopeOperations = {
  'workflow:list': 'getWorkflows',
  'workflow:read': 'getWorkflow',
  'execution:list': 'getExecutions',
  'execution:read': 'getExecution',
};

export const readScopes = Object.keys(readScopeOperations);
