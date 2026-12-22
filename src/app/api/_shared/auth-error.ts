import { NextResponse } from 'next/server';

// Only translate errors from requireSession/requireRole, not downstream provider failures.
export function authErrorResponse(error: unknown) {
  if (!(error instanceof Error) || !('status' in error)) return null;
  const { status, message } = error;
  if ((status === 401 && message === 'UNAUTHORIZED') ||
      (status === 403 && message === 'FORBIDDEN')) {
    return NextResponse.json({ error: message }, {
      status,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  return null;
}
