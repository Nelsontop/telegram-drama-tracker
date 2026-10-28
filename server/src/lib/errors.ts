export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const errors = {
  badRequest(message = '请求参数不合法', details?: unknown): AppError {
    return new AppError(400, 'bad_request', message, details);
  },
  unauthorized(message = '请先登录'): AppError {
    return new AppError(401, 'unauthorized', message);
  },
  forbidden(message = '无权执行该操作'): AppError {
    return new AppError(403, 'forbidden', message);
  },
  notFound(message = '对象不存在'): AppError {
    return new AppError(404, 'not_found', message);
  },
  conflict(message = '状态冲突', details?: unknown): AppError {
    return new AppError(409, 'conflict', message, details);
  },
  unprocessable(message: string, details?: unknown): AppError {
    return new AppError(422, 'unprocessable', message, details);
  },
  tooManyRequests(message = '请求过于频繁', retryAfterSeconds?: number): AppError {
    return new AppError(429, 'rate_limited', message, { retryAfterSeconds });
  },
  internal(message = '服务内部错误', details?: unknown): AppError {
    return new AppError(500, 'internal_error', message, details);
  },
  serviceUnavailable(message = '外部依赖不可用', details?: unknown): AppError {
    return new AppError(503, 'service_unavailable', message, details);
  },
};

/** Narrow unknown thrown values into an AppError-compatible shape. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof Error) return errors.internal(error.message);
  return errors.internal(String(error));
}
