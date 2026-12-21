const assert = require('assert');
const { validateTemplate } = require('../lib/validator');
const { resolveStepPrompt, buildOutputContract } = require('../lib/promptEngine');
const { detectSlopMarkers, planStepResponse } = require('../lib/stepRunner');

// 1. Validator accepts valid constraints/avoid and rejects malformed values.
const validTemplate = {
  title: 'Test Template',
  steps: [
    {
      id: 'step-1',
      prompt: 'Build the module.',
      targetFiles: ['src/app.js'],
      constraints: ['Use strict error handling'],
      avoid: ['Mock data in production code']
    }
  ]
};
assert.strictEqual(validateTemplate(validTemplate).valid, true);

const invalidTemplate = {
  title: 'Invalid Template',
  steps: [
    {
      id: 'step-1',
      prompt: 'Build the module.',
      constraints: 'not-an-array',
      avoid: ['']
    }
  ]
};
const invalidResult = validateTemplate(invalidTemplate);
assert.strictEqual(invalidResult.valid, false);
assert.ok(invalidResult.errors.some((e) => e.includes('constraints must be an array')));
assert.ok(invalidResult.errors.some((e) => e.includes('avoid must contain non-empty strings')));

// 2. Prompt engine appends Output Contract when constraints/avoid are present.
const resolved = resolveStepPrompt(validTemplate.steps[0], {});
assert.ok(resolved.outputContract.includes('### OUTPUT CONTRACT'));
assert.ok(resolved.outputContract.includes('src/app.js'));
assert.ok(resolved.outputContract.includes('Use strict error handling'));
assert.ok(resolved.outputContract.includes('Mock data in production code'));
assert.ok(resolved.resolvedPrompt.includes(resolved.outputContract));

// Backward compatibility: steps without constraints/avoid produce no contract block.
assert.strictEqual(buildOutputContract({ id: 's', prompt: 'Hi' }), '');

// 3. Clean code triggers zero slop warnings.
const cleanWarnings = detectSlopMarkers([
  {
    path: 'src/app.js',
    content: [
      'function add(a, b) {',
      '  if (typeof a !== "number" || typeof b !== "number") {',
      '    throw new TypeError("Expected numbers");',
      '  }',
      '  return a + b;',
      '}'
    ].join('\n')
  }
]);
assert.deepStrictEqual(cleanWarnings, []);

// 4. Detects common slop markers and skips placeholder key check in .env.example.
const noisyWarnings = detectSlopMarkers([
  {
    path: 'src/service.js',
    content: [
      '// ... existing code ...',
      '// TODO: implement retry logic',
      'try { run(); } catch (err) {}',
      'const apiKey = "YOUR_API_KEY_HERE";'
    ].join('\n')
  },
  {
    path: '.env.example',
    content: 'API_KEY=YOUR_API_KEY_HERE\n'
  }
]);
const markers = noisyWarnings.map((w) => w.marker);
assert.ok(markers.includes('elision-comment'));
assert.ok(markers.includes('placeholder-stub'));
assert.ok(markers.includes('empty-catch'));
assert.ok(markers.includes('placeholder-api-key'));
assert.strictEqual(noisyWarnings.filter((w) => w.path === '.env.example').length, 0);

// 5. planStepResponse exposes slopWarnings.
const reply = '```js src/bad.js\n// ... existing code ...\nexport const x = 1;\n```';
const plan = planStepResponse(process.cwd(), reply, ['src/bad.js']);
assert.ok(Array.isArray(plan.slopWarnings));
assert.ok(plan.slopWarnings.some((w) => w.marker === 'elision-comment'));

console.log('test-anti-slop: PASSED');
