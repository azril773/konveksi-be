import type { FastifyReply } from 'fastify';

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly fieldErrors?: Record<string, string>
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function badRequest(
  code: string,
  message: string,
  fieldErrors?: Record<string, string>
): AppError {
  return new AppError(400, code, message, fieldErrors);
}

export function unauthorized(message = 'Sesi tidak valid atau sudah berakhir'): AppError {
  return new AppError(401, 'UNAUTHORIZED', message);
}

export function notFound(entity: string): AppError {
  return new AppError(404, 'NOT_FOUND', `${entity} tidak ditemukan`);
}

export function conflict(code: string, message: string): AppError {
  return new AppError(409, code, message);
}

export function sendError(error: unknown, reply: FastifyReply): void {
  if (error instanceof AppError) {
    void reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}),
      },
    });
    return;
  }

  reply.log.error({ err: error }, 'Unhandled request error');
  void reply.status(500).send({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Terjadi kesalahan pada server',
    },
  });
}
