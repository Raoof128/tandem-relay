import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

function run(command, args) {
  const { status, error } = spawnSync(command, args, { stdio: 'inherit' });
  if (error || status !== 0) process.exit(status || 1);
}

// A few suites bring up several subprocesses. Allow one file at a time on
// memory-constrained machines without changing any protocol deadlines.
const jobs = process.env.TANDEM_TEST_JOBS ?? '2';
if (!/^[1-4]$/.test(jobs)) {
  console.error('TANDEM_TEST_JOBS must be an integer from 1 to 4.');
  process.exit(1);
}
const filters = process.argv.slice(2);
const names = readdirSync('tests').filter(
  (s) => s.endsWith('.test.ts') && (!filters.length || filters.some((f) => s.includes(f))),
);
if (!names.length) {
  console.error('No matching tests');
  process.exit(1);
}
run('npm', ['run', 'build', '--silent']);
run(process.execPath, [
  '--test',
  '--test-concurrency=' + jobs,
  ...names.map((name) => 'dist/tests/' + name.replace(/\.ts$/, '.js')),
]);
