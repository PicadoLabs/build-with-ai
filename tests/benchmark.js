const { resolveStepPrompt } = require('../lib/promptEngine');
const { detectSlopMarkers } = require('../lib/stepRunner');

const tasks = [
  { name: 'orders', decisions: { database: 'PostgreSQL', cache: 'Redis' }, modules: ['create', 'list', 'cancel'] },
  { name: 'notes', decisions: { database: 'SQLite', cache: 'Memory' }, modules: ['save', 'search', 'archive'] }
];

const separator = '\n---\n';

// Model a responder that only remembers instructions in the current file section.
function respond(prompt) {
  return prompt.split(separator).map((section) => {
    const pathMatch = section.match(/Build (\S+\.js)/);
    if (!pathMatch) {
      throw new Error(`Could not determine target file path from section: ${section}`);
    }
    const [, path] = pathMatch;
    const database = section.match(/\b(PostgreSQL|SQLite)\b/)?.[1] || 'MySQL';
    const cache = section.match(/\b(Redis|Memory)\b/)?.[1] || 'None';
    const content = [`exports.database = '${database}';`, `exports.cache = '${cache}';`];
    if (!section.includes('Do not elide code')) content.push('// TODO: implement validation');
    if (!section.includes('Handle errors explicitly')) content.push('try { validate(); } catch {}');
    return { path, content: content.join('\n') };
  });
}

function score(files, decisions) {
  const expected = Object.entries(decisions);
  let retained = 0;
  for (const { content } of files) {
    const lines = content.split('\n');
    for (const [key, value] of expected) {
      if (lines.includes(`exports.${key} = '${value}';`)) retained++;
    }
  }
  const checks = files.length * expected.length;
  return {
    retained,
    checks,
    retentionPercent: checks ? (100 * retained) / checks : 0,
    markers: detectSlopMarkers(files).length
  };
}

function benchmark({ name, decisions, modules }) {
  const steps = modules.map((part) => ({
    prompt: `Build ${name}/${part}.js using the chosen database and cache.`,
    constraints: ['Validate inputs.']
  }));
  const brief = `Use ${decisions.database} and ${decisions.cache}. Do not elide code. Handle errors explicitly. Validate inputs.`;
  const single = respond([brief, steps.map((step) => step.prompt).join(separator)].join('\n'));
  const workflow = steps.flatMap((step) => respond(resolveStepPrompt(step, { decisions }).resolvedPrompt));
  const baseline = score(single, decisions);
  const guided = score(workflow, decisions);
  return {
    name,
    baseline,
    guided,
    retentionGainPoints: guided.retentionPercent - baseline.retentionPercent,
    markerReductionPercent: baseline.markers ? (100 * (baseline.markers - guided.markers)) / baseline.markers : null
  };
}

function run() {
  return tasks.map(benchmark);
}

if (require.main === module) console.log(JSON.stringify(run(), null, 2));

module.exports = { run, score };
