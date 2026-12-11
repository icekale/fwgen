/** An error that maps directly onto an API response. */
export class HttpError extends Error {
  status: number;
  extra: Record<string, unknown>;

  constructor(status: number, detail: string, extra: Record<string, unknown> = {}) {
    super(detail);
    this.name = 'HttpError';
    this.status = status;
    this.extra = extra;
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
