/**
 * Consistent cursor pagination for list endpoints (issue #57).
 *
 * Cursors are opaque base64url offsets, so clients cannot depend on internal
 * row numbers and the API can change the underlying representation later.
 */

export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 100;

/** Paginated response envelope shared by all list endpoints. */
export interface PaginatedEnvelope<T> {
  readonly data: readonly T[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
}

/** Encodes an offset as an opaque cursor. */
export function encodeCursor(offset: number): string {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error('cursor offset must be a non-negative integer');
  }
  return Buffer.from(`offset:${offset}`, 'utf8').toString('base64url');
}

/** Decodes an opaque cursor to an offset; invalid cursors yield 0. */
export function decodeCursor(cursor: unknown): number {
  if (typeof cursor !== 'string' || cursor.length === 0) return 0;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const match = /^offset:(\d+)$/.exec(decoded);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

/** Slices an already-filtered list and returns the shared envelope. */
export function paginate<T>(
  items: readonly T[],
  cursor: unknown,
  limit: number = DEFAULT_LIST_LIMIT
): PaginatedEnvelope<T> {
  const offset = decodeCursor(cursor);
  const size = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(limit)));
  const slice = items.slice(offset, offset + size);
  const hasMore = offset + size < items.length;
  return {
    data: slice,
    next_cursor: hasMore ? encodeCursor(offset + size) : null,
    has_more: hasMore,
  };
}
