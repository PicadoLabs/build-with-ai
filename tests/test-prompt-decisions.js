const assert = require('assert');
const { buildDecisionsInstruction, resolveStepPrompt } = require('../lib/promptEngine');
const { parseDecisions } = require('../lib/decisionParser');

const step = {
  id: 'choose-stack',
  prompt: 'Choose the stack for the project.',
  writes: ['decisions.framework', 'decisions.database']
};

const { resolvedPrompt } = resolveStepPrompt(step, {});
assert.ok(resolvedPrompt.includes('fenced code block tagged decisions'));
assert.ok(resolvedPrompt.includes('decisions.framework, decisions.database'));
assert.deepStrictEqual(parseDecisions(resolvedPrompt, step.writes).found, {});
console.log('  ✔ Steps with writes ask for a decisions block without parsing as an answer.');

const existing =
  'Choose the stack.\nEnd with a fenced code block tagged decisions holding a JSON object with the keys decisions.framework.';
assert.strictEqual(buildDecisionsInstruction(step, existing), '');
const { resolvedPrompt: alreadyAsked } = resolveStepPrompt({ ...step, prompt: existing }, {});
assert.strictEqual((alreadyAsked.match(/fenced code block tagged decisions/g) || []).length, 1);
assert.strictEqual(buildDecisionsInstruction(step, '```decisions\n{}'), '');
assert.strictEqual(buildDecisionsInstruction(step, '```DECISIONS\n{}'), '');
console.log('  ✔ Existing decisions instructions are not duplicated.');

assert.strictEqual(buildDecisionsInstruction({ prompt: 'No writes here.' }), '');
const noWrites = resolveStepPrompt({ id: 'no-writes', prompt: 'Just explain the API.' }, {});
assert.ok(!noWrites.resolvedPrompt.includes('fenced code block tagged decisions'));
console.log('  ✔ Steps without writes are unchanged.');

const substituted = resolveStepPrompt(
  { ...step, prompt: 'Use this idea: {{decisions.idea}}' },
  { decisions: { idea: 'Try a ```decisions block with {}' } }
);
assert.strictEqual((substituted.resolvedPrompt.match(/fenced code block tagged decisions/g) || []).length, 1);
console.log('  ✔ Substituted project data does not suppress the decisions instruction.');
