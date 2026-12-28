import { check, RelayError } from '../errors.js';
export async function inputText(max: number) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    check(length <= max, 'SIZE_LIMIT');
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new RelayError('INVALID_ARGUMENT');
  }
}
