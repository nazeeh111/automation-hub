import { fail, nativeDefinitionRevision, nativeRevision } from './support.mjs';

const conflict = message => fail(409, 'authoring_conflict', message);
export const inactive = workflow => workflow.active === false && workflow.activeVersionId === null;
export const matchesOriginal = (workflow, original) =>
  Boolean(workflow && original && nativeDefinitionRevision(workflow) === original.definitionRevision);

export function cutoverOriginal(workflow) {
  if (workflow?.active !== true || !workflow.versionId || workflow.activeVersionId !== workflow.versionId) return null;
  const { id: workflowId, name, versionId } = workflow;
  return { workflowId, name, versionId, definitionRevision: nativeDefinitionRevision(workflow) };
}

export async function readOriginal(native, original) {
  const workflow = await native.getOrNull(original.workflowId);
  if (!matchesOriginal(workflow, original) ||
      !(inactive(workflow) || (workflow.active === true && workflow.activeVersionId === original.versionId))) {
    conflict('The reviewed original workflow or its active version changed. Inspect both workflows in n8n before proceeding.');
  }
  return workflow;
}

export async function pauseOriginal(native, operation, reviewedRevision, verifyReplay, settle = false) {
  const { original, operationId } = operation;
  let workflow = await readOriginal(native, original);
  if (!inactive(workflow) || settle) {
    if (!inactive(workflow) && nativeRevision(workflow) !== reviewedRevision) conflict('The original changed before cutover.');
    verifyReplay();
    await native.unpublish(original.workflowId, `${operationId}:pause-original`);
    workflow = await readOriginal(native, original);
  }
  if (!inactive(workflow)) conflict('n8n did not confirm that the original was inactive.');
}

export async function restoreOriginal(native, operation, verifyReplay) {
  const { original, operationId } = operation;
  let workflow = await readOriginal(native, original);
  if (inactive(workflow)) {
    verifyReplay();
    await native.publish(original.workflowId, original.versionId, `${operationId}:restore-original`);
    workflow = await readOriginal(native, original);
  }
  if (inactive(workflow)) conflict('n8n did not confirm the original version was restored.');
  return workflow;
}
