import { readdirSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { resolve, join, relative, dirname, isAbsolute } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = realpathSync(join(import.meta.dirname, '..'));
const pages = [
  ...readdirSync(root).filter((p) => p.endsWith('.md')),
  ...['docs', 'skills', '.github'].flatMap((dir) =>
    readdirSync(join(root, dir), { recursive: true })
      .filter((p) => p.endsWith('.md'))
      .map((p) => join(dir, p)),
  ),
];
const errors = [];
const content = new Map(pages.map((p) => [join(root, p), readFileSync(join(root, p), 'utf8')]));
const outside = (p) => relative(root, p).startsWith('..');
let checks = 0;
let blocks = 0;
for (const [file, source] of content) {
  const name = relative(root, file);
  // Check examples without executing shell commands, reading user profiles or
  // contacting the signed-in clients. Remote sites are outside this check.
  const text = source.replace(/^```([^\n]*)\n([\s\S]*?)^```\s*$/gm, (_, language, block) => {
    try {
      if (language === 'json') JSON.parse(block);
      if (['sh', 'bash'].includes(language)) {
        const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-n'], {
          input: block,
          env: { PATH: '/usr/bin:/bin' },
          timeout: 10000,
        });
        if (result.status !== 0) throw new Error('Invalid shell example');
      }
      if (['sh', 'bash', 'json'].includes(language)) blocks++;
    } catch (e) {
      errors.push(name + ' ' + e.message);
    }
    return '\n';
  });
  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^https?:\/\//.test(target)) continue;
    checks++;
    const [path, fragment] = target.split('#');
    const destination = path ? resolve(dirname(file), decodeURIComponent(path)) : file;
    if (
      isAbsolute(path) ||
      outside(destination) ||
      !existsSync(destination) ||
      outside(realpathSync(destination))
    ) {
      errors.push(name + ' links to missing or external file ' + target);
    } else if (fragment && content.has(destination)) {
      const headings = [...content.get(destination).matchAll(/^#{1,6}\s+(.+)$/gm)];
      const slugs = headings.map(([, title]) =>
        title
          .toLowerCase()
          .trim()
          .replace(/[^\p{L}\p{N}_ -]/gu, '')
          .replaceAll(' ', '-'),
      );
      if (!slugs.includes(decodeURIComponent(fragment)))
        errors.push(name + ' links to unknown heading ' + target);
    }
  }
}
if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else
  console.log(
    'Checked ' +
      pages.length +
      ' documents, ' +
      checks +
      ' local links and ' +
      blocks +
      ' code examples.',
  );
