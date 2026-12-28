import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const source = dirname(import.meta.dirname);
const name = 'tandem-relay';
const version = '0.5.0';
// Exact byte digests from the 0.2.0 to 0.4.0 source archives' SHA256SUMS.
// A version string in a Markdown file cannot establish that it is unmodified.
const sharedSkill02 = 'e2a740d8892b31d15a036633e727344daa9e0b312020e58de624af244914b057';
const claude04 = 'a3dbd812b2848ba5f6c4c8a32ebaa6447ac0207db96c812e3d545069a5b90052';
const previousSkills = {
  codex: [
    sharedSkill02,
    'f824c0b3c96bee41fedfdaad6c2c2a401d35bf6bb72f103698eecf62df148ce1',
    'fb0cd61b09b512aacddc97503c2d19ef238fd89891e4dedc746925fc52dcadd7',
  ],
  claude: [sharedSkill02, 'a6417a1de0887aa21d81f789138665b8ef1a5c621682270433577f1bebb53345', claude04],
};
const previousMetadata = '46fe8378cc4e65ba9b6711d3dc565cb4a580a079cd9374b5b6f5831f529315ae';
const skill = join(source, 'skills', name);
const inventory = '.dependencies.sha256';
const inspect = (path) => lstatSync(path, { throwIfNoEntry: false });

class InstallError extends Error {}

function requireSafe(condition, message) {
  if (!condition) throw new InstallError(message);
}

function owned(path, directory) {
  const stat = lstatSync(path);
  requireSafe(
    (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
      stat.uid === process.getuid() &&
      !(stat.mode & 0o022),
    'Unsafe destination. Check ownership, permissions and links in the installation paths.',
  );
}

// Never descend through a symlink, even when the final location is missing.
function parent(home, ...parts) {
  let path = home;
  for (const part of parts) {
    path = join(path, part);
    if (!inspect(path)) mkdirSync(path, { mode: 0o700 });
    owned(path, true);
  }
  return path;
}

function tree(root, installed, paths = ['.']) {
  const files = new Map();
  // A pre-existing destination may be unrelated and arbitrarily large.
  let bytesLeft = 128 * 1024 * 1024;
  let entriesLeft = 20_000;
  function visit(relative) {
    const path = join(root, relative);
    const entry = lstatSync(path);
    entriesLeft--;
    bytesLeft -= entry.size;
    requireSafe(
      entriesLeft >= 0 && bytesLeft >= 0,
      'Unexpected installation size. Review the build and existing destinations.',
    );
    if (installed) owned(path, entry.isDirectory());
    if (entry.isDirectory()) {
      for (const item of readdirSync(path).sort()) visit(join(relative, item));
    } else {
      requireSafe(entry.isFile(), 'Expected regular files in the build and skill directories.');
      files.set(relative, readFileSync(path));
    }
  }
  for (const path of paths) {
    const absolute = join(root, path);
    requireSafe(realpathSync(absolute) === absolute, 'Linked files or directories are unsupported.');
    visit(path);
  }
  return files;
}

function dependencyDigest(files) {
  const hash = createHash('sha256');
  for (const [path, data] of files) {
    if (path.startsWith('node_modules/')) hash.update(JSON.stringify([path, data.length])).update(data);
  }
  return Buffer.from(hash.digest('hex') + '\n');
}

function matches({ target, expected, runtime }) {
  if (!inspect(target)) return false;
  const files = tree(target, true);
  if (runtime) {
    // A matching package-lock alone would miss a partial or damaged installation.
    const recorded = files.get(inventory);
    if (!recorded?.equals(dependencyDigest(files))) return false;
    files.delete(inventory);
    for (const path of files.keys()) if (path.startsWith('node_modules/')) files.delete(path);
  }
  return (
    files.size === expected.size && [...expected].every(([path, data]) => files.get(path)?.equals(data))
  );
}

const digest = (bytes) => bytes && createHash('sha256').update(bytes).digest('hex');

function knownSkill(bytes, client) {
  if (previousSkills[client].includes(digest(bytes))) return true;
  if (!bytes || client !== 'claude') return false;
  // Starting in 0.4.0, installation replaces exactly one command with a
  // version pinned to this interpreter. Never normalize an arbitrary path,
  // command or other edited byte before comparing with the archive.
  const { installed, expected } = hookLines('/tandem-relay/0.4.0/dist/src/tandem.js');
  const command = Buffer.from(installed);
  const index = bytes.indexOf(command);
  if (index < 0 || index !== bytes.lastIndexOf(command)) return false;
  const normalized = Buffer.concat([
    bytes.subarray(0, index),
    Buffer.from(expected),
    bytes.subarray(index + command.length),
  ]);
  return digest(normalized) === claude04;
}

function unchangedPreviousSkill(target, client) {
  const files = tree(target, true);
  // Also preserve unfamiliar empty directories, which aren't in the file map.
  return (
    files.size === 2 &&
    knownSkill(files.get('SKILL.md'), client) &&
    digest(files.get('agents/openai.yaml')) === previousMetadata &&
    readdirSync(target).length === 2 &&
    readdirSync(join(target, 'agents')).length === 1
  );
}

function hookLines(launcher, action = 'watch-claude') {
  // GUI launches often omit nvm from PATH. Pin the interpreter used for the
  // installation, quoting it separately for the shell and the YAML reader.
  const node = realpathSync(process.execPath);
  const file = lstatSync(node);
  requireSafe(
    isAbsolute(node) &&
      !/[\p{C}\p{Zl}\p{Zp}:]/u.test(node) &&
      file.isFile() &&
      file.mode & 0o111 &&
      !(file.mode & 0o022) &&
      (file.uid === 0 || file.uid === process.getuid()),
    'Use an absolute, trusted Node installation path for the Claude hook.',
  );
  const args = '"$HOME/.local/share' + launcher + '" ' + action;
  const expected = "          command: 'exec node " + args + "'";
  const quoted = "'" + node.replaceAll("'", "'\\''") + "'";
  const installed = '          command: ' + JSON.stringify('exec ' + quoted + ' ' + args);
  return { installed, expected };
}

function desktopHook(bytes, launcher) {
  const lines = bytes.toString('utf8').split('\n');
  const end = lines.indexOf('---', 1);
  const invalid = 'Check the canonical Claude Code hook command.';
  requireSafe(lines[0] === '---' && end > 0, invalid);
  const watch = hookLines(launcher);
  const submit = hookLines(launcher, 'submit-claude');
  const guard = hookLines(launcher, 'guard-claude');
  const allowed = new Map([
    [watch.expected, watch.installed],
    [submit.expected, submit.installed],
    [guard.expected, guard.installed],
  ]);
  // The watcher is required. Older skills omit the submit or guard hooks.
  // Never leave a duplicate or unrecognized hook using PATH.
  for (let i = 1; i < end; i++) {
    if (!/^\s*command\s*:/.test(lines[i])) continue;
    const value = allowed.get(lines[i]);
    requireSafe(value && lines.lastIndexOf(lines[i]) === i, invalid);
    allowed.delete(lines[i]);
    lines[i] = value;
  }
  requireSafe(!allowed.has(watch.expected), invalid);
  return Buffer.from(lines.join('\n'));
}

function dependencies(stage, home) {
  const child = spawnSync(
    'npm',
    // The SDK supplies session metadata. Use the installed, verified native
    // clients instead of downloading optional platform-specific executables.
    [
      'ci',
      '--omit=dev',
      '--omit=optional',
      '--ignore-scripts',
      '--no-bin-links',
      '--no-audit',
      '--no-fund',
    ],
    {
      cwd: stage,
      env: {
        HOME: home,
        PATH: dirname(process.execPath) + ':/usr/bin:/bin',
        npm_config_userconfig: '/dev/null',
      },
      stdio: 'ignore',
      timeout: 120_000,
      killSignal: 'SIGKILL',
    },
  );
  requireSafe(
    !child.error && child.status === 0,
    'Production npm ci failed. Check npm access and the lockfile, then retry.',
  );
  writeFileSync(join(stage, inventory), dependencyDigest(tree(stage, true)), {
    flag: 'wx',
    mode: 0o600,
  });
}

function reserveAndPublish(stage, target) {
  // POSIX rename can replace another installer's empty directory on a race.
  mkdirSync(target, { mode: 0o700 });
  try {
    renameSync(stage, target);
  } catch (error) {
    rmdirSync(target);
    throw error;
  }
}

function publish(entry, home, storage, backup) {
  const { target, expected, runtime } = entry;
  // Keep unverified staging files and prior skills out of host discovery.
  const stage = mkdtempSync(join(storage, '.tandem-stage-'));
  let published = false;
  try {
    for (const [relative, bytes] of expected) {
      const path = join(stage, relative);
      mkdirSync(dirname(path), { mode: 0o700, recursive: true });
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    }
    if (runtime) dependencies(stage, home);
    requireSafe(matches({ ...entry, target: stage }), 'Failed to verify staged files.');
    if (entry.upgrade) {
      const prior = join(backup, entry.client);
      requireSafe(
        unchangedPreviousSkill(target, entry.client),
        'The skill changed during installation.',
      );
      renameSync(target, prior);
      try {
        requireSafe(
          unchangedPreviousSkill(prior, entry.client),
          'The skill changed during installation.',
        );
        reserveAndPublish(stage, target);
      } catch (error) {
        // If another installer has already claimed this path, retain the
        // previous directory in the private backup instead of replacing it.
        if (!inspect(target)) reserveAndPublish(prior, target);
        throw error;
      }
    } else reserveAndPublish(stage, target);
    published = true;
  } finally {
    if (!published) rmSync(stage, { force: true, recursive: true });
  }
}

function install() {
  process.umask(0o077);
  const input = process.env.HOME;
  requireSafe(
    process.argv.length === 2 &&
      input &&
      isAbsolute(input) &&
      !input.split('/').includes('..') &&
      typeof process.getuid === 'function',
    'Run node scripts/install-skills.mjs with an absolute user HOME on macOS or Linux.',
  );
  const requested = resolve(input);
  const home = realpathSync(requested);
  const macAlias =
    process.platform === 'darwin' &&
    /^\/(tmp|var)\//.test(requested) &&
    home === '/private' + requested;
  requireSafe(
    home !== '/' && (home === requested || macAlias),
    'Use a canonical, unlinked HOME directory.',
  );
  owned(home, true);
  const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  requireSafe(
    pkg.name === name && pkg.version === version,
    'The installer and release versions differ.',
  );
  const shared = tree(skill, false);
  const claude = shared.get('claude.md');
  shared.delete('claude.md');
  const launcher = '/' + name + '/' + version + '/dist/src/tandem.js';
  requireSafe(
    shared.size === 2 &&
      shared.has('agents/openai.yaml') &&
      shared.get('SKILL.md')?.includes(launcher) &&
      (!claude || claude.includes(launcher)),
    'Check the canonical skill and runtime version.',
  );
  const runtime = tree(source, false, [
    'package.json',
    'package-lock.json',
    'migrations',
    'dist/src',
    'dist/tests/demo.js',
    'dist/tests/fixture-adapter.js',
  ]);
  requireSafe(
    runtime.has('dist/src/tandem.js'),
    'Build the Tandem Relay launcher before installation.',
  );
  const storage = parent(home, '.local', 'share', name);
  const entries = [
    {
      label: 'runtime',
      target: join(storage, version),
      expected: runtime,
      runtime: true,
    },
    {
      label: 'Codex skill',
      client: 'codex',
      target: join(parent(home, '.agents', 'skills'), name),
      expected: shared,
    },
    {
      label: 'Claude Code skill',
      client: 'claude',
      target: join(parent(home, '.claude', 'skills'), name),
      // Only the Claude installation should receive Claude-specific hooks.
      expected: claude ? new Map(shared).set('SKILL.md', desktopHook(claude, launcher)) : shared,
    },
  ];
  const missing = entries.filter((entry) => {
    if (!inspect(entry.target)) return true;
    if (matches(entry)) return false;
    requireSafe(
      entry.client && unchangedPreviousSkill(entry.target, entry.client),
      'Different ' + entry.label + ' already exists. Review and move it aside before reinstalling.',
    );
    entry.upgrade = true;
    return true;
  });
  let backup;
  for (const entry of missing) {
    if (entry.upgrade && !backup) {
      backup = mkdtempSync(join(storage, 'skill-backup-'));
      console.log(
        'Preserving previous skills under ~/.local/share/tandem-relay/' + basename(backup) + '/',
      );
    }
    publish(entry, home, storage, backup);
  }
  requireSafe(
    entries.every(matches),
    'Installation verification failed. Review the three destinations.',
  );
  console.log(
    'Verified Tandem Relay ' +
      version +
      ' and both personal skills. ' +
      (missing.length
        ? 'Installed ' + missing.map((entry) => entry.label).join(', ') + '.'
        : 'Already current.'),
  );
}

try {
  install();
} catch (error) {
  console.error(
    error instanceof InstallError
      ? error.message
      : 'Installation failed. Check the build and destination directories, then retry.',
  );
  process.exitCode = 1;
}
