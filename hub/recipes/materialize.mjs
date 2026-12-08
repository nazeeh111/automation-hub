import { nativeRecipes, recipeWorkflowJson } from './workflows.mjs';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--list') {
  for (const [id, recipe] of Object.entries(nativeRecipes)) console.log(`${id}\t${recipe.name}`);
} else if (args.length === 1 && Object.hasOwn(nativeRecipes, args[0])) {
  process.stdout.write(recipeWorkflowJson(args[0]));
} else {
  console.error('Usage: node hub/recipes/materialize.mjs --list | <recipe-id>');
  process.exitCode = 1;
}
