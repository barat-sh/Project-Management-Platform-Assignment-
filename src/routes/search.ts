import { Router, Response, NextFunction } from 'express';
import { AuthRequest, authenticate } from '../middleware/auth';
import { prisma } from '../lib/prisma';

const router = Router();

/**
 * @swagger
 * /api/search:
 *   get:
 *     tags: [Search]
 *     summary: Full-text search across issues with structured filters
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         schema: { type: string }
 *         description: Full-text search query
 *       - in: query
 *         name: projectId
 *         schema: { type: string }
 *       - in: query
 *         name: status
 *         schema: { type: string }
 *       - in: query
 *         name: assignee
 *         schema: { type: string }
 *         description: assigneeId or displayName
 *       - in: query
 *         name: priority
 *         schema: { type: string, enum: [LOWEST, LOW, MEDIUM, HIGH, HIGHEST] }
 *       - in: query
 *         name: type
 *         schema: { type: string }
 *       - in: query
 *         name: label
 *         schema: { type: string }
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 */
router.get('/', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { q, projectId, status, assignee, priority, type, label, cursor, limit: limitStr } = req.query;
    const limit = Math.min(parseInt(limitStr as string) || 20, 100);

    // Build cursor condition
    let cursorWhere = '';
    const cursorParams: unknown[] = [];
    if (cursor) {
      const decoded = Buffer.from(cursor as string, 'base64').toString('utf8');
      const [createdAt, id] = decoded.split('__');
      cursorWhere = `AND (i.created_at < $${cursorParams.length + 1} OR (i.created_at = $${cursorParams.length + 2} AND i.id < $${cursorParams.length + 3}))`;
      cursorParams.push(new Date(createdAt), new Date(createdAt), id);
    }

    // Build search vector condition
    let searchWhere = '';
    const searchParams: unknown[] = [...cursorParams];
    if (q) {
      searchParams.push(q);
      searchWhere = `AND to_tsvector('english', i.title || ' ' || COALESCE(i.description, '')) @@ plainto_tsquery('english', $${searchParams.length})`;
    }

    // Structured filters
    const filterClauses: string[] = [];
    if (projectId) { searchParams.push(projectId); filterClauses.push(`i.project_id = $${searchParams.length}`); }
    if (status) { searchParams.push(status); filterClauses.push(`ws.name = $${searchParams.length}`); }
    if (priority) { searchParams.push(priority); filterClauses.push(`i.priority = $${searchParams.length}`); }
    if (type) { searchParams.push(type); filterClauses.push(`i.type = $${searchParams.length}`); }
    if (label) { searchParams.push(label); filterClauses.push(`$${searchParams.length} = ANY(i.labels)`); }
    if (assignee) {
      searchParams.push(`%${assignee}%`);
      filterClauses.push(`(u.display_name ILIKE $${searchParams.length} OR i.assignee_id = $${searchParams.length - 1})`);
      searchParams[searchParams.length - 2] = assignee;
    }

    const filterWhere = filterClauses.length > 0 ? 'AND ' + filterClauses.join(' AND ') : '';

    searchParams.push(limit + 1);
    const rows = await prisma.$queryRawUnsafe<any[]>(`
      SELECT
        i.id, i.issue_key, i.project_id, i.type, i.title, i.description,
        i.priority, i.story_points, i.labels, i.created_at, i.updated_at,
        i.assignee_id, i.reporter_id, i.sprint_id, i.status_id,
        ws.name as status_name, ws.color as status_color,
        u.display_name as assignee_name
      FROM issues i
      JOIN workflow_statuses ws ON ws.id = i.status_id
      LEFT JOIN users u ON u.id = i.assignee_id
      WHERE 1=1
        ${cursorWhere}
        ${searchWhere}
        ${filterWhere}
      ORDER BY i.created_at DESC, i.id DESC
      LIMIT $${searchParams.length}
    `, ...searchParams);

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last
      ? Buffer.from(`${new Date(last.created_at).toISOString()}__${last.id}`).toString('base64')
      : null;

    res.json({ items, nextCursor, hasMore });
  } catch (err) {
    next(err);
  }
});

export default router;
