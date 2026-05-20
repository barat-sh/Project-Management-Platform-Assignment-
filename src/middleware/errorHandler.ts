import { Request, Response, NextFunction } from 'express';

export class AppError extends Error {
  constructor(
    public statusCode: number,
    public message: string,
    public details?: unknown
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function errorHandler(err: Error, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: err.message,
      ...(err.details ? { details: err.details as object } : {}),
    });
  }

  // Prisma unique constraint
  if ((err as any).code === 'P2002') {
    return res.status(409).json({ error: 'Resource already exists' });
  }

  // Prisma not found
  if ((err as any).code === 'P2025') {
    return res.status(404).json({ error: 'Resource not found' });
  }

  console.error(err);
  return res.status(500).json({ error: 'Internal server error' });
}
