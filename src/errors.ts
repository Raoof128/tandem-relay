export class RelayError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'RelayError';
  }
}

export function check(value: unknown, code: string): asserts value {
  if (!value) throw new RelayError(code);
}
