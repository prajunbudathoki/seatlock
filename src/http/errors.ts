/**
 * Every error response follows RFC 9457 "Problem Details for HTTP APIs":
 *
 *   { "type": "...", "title": "...", "status": 409, "detail": "...", ...extensions }
 *
 * `type` identifies the *kind* of problem so clients can branch on it. Plain HTTP errors use
 * "about:blank" (the RFC default, meaning "the status code says it all"); domain problems
 * use a stable relative identifier such as "/problems/seat-unavailable".
 */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  [extension: string]: unknown;
}

interface AppErrorOptions {
  type?: string;
  detail?: string;
  /** Extra machine-readable fields, e.g. { unavailableSeatIds: [...] }. */
  extensions?: Record<string, unknown>;
  /** Response headers this error requires, e.g. WWW-Authenticate on a 401. */
  headers?: Record<string, string>;
  cause?: unknown;
}

/**
 * An error we raise on purpose and that is safe to show to the client.
 * Anything that is NOT an AppError is treated as an unexpected bug and becomes a generic 500.
 */
export class AppError extends Error {
  override name = 'AppError';
  readonly status: number;
  readonly title: string;
  readonly type: string;
  readonly detail: string | undefined;
  readonly extensions: Record<string, unknown>;
  readonly headers: Record<string, string>;

  constructor(status: number, title: string, options: AppErrorOptions = {}) {
    super(options.detail ?? title, { cause: options.cause });
    this.status = status;
    this.title = title;
    this.type = options.type ?? 'about:blank';
    this.detail = options.detail;
    this.extensions = options.extensions ?? {};
    this.headers = options.headers ?? {};
  }

  toProblem(): ProblemDetails {
    return {
      ...this.extensions,
      type: this.type,
      title: this.title,
      status: this.status,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
    };
  }
}

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';
