import { Router, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { config } from '../config';
import { AuthRequest, authenticate } from '../middleware/auth';

const router = Router();

const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: config.databaseUrl.includes('sslmode=require') ? { rejectUnauthorized: false } : undefined,
});

/**
 * @swagger
 * /api/search:
 *   get:
 *     tags: [Search]
 *     summary: Full-text search across issues with structured filters and cursor pagination
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         schema: { type: string }
 *         description: Full-text search term
 *       - in: query
 *         name: projectId
 *         schema: { type: string }
 *       - in: query
 *         name: status
 *         schema: { type: string }
 *         description: Status name (e.g. "In Progress")
 *       - in: query
 *         name: assignee
 *         schema: { type: string }
 *         description: Assignee displayName (partial match)
 *       - in: query
 *         name: priority
 *         schema: { type: string, enum: [LOWEST, LOW, MEDIUM, HIGH, HIGHEST] }
 *       - in: query
 *         name: type
 *         schema: { type: string, enum: [EPIC, STORY, TASK, BUG, SUBTASK] }
 *       - in: query
 *         name: label
 *         schema: { type: string }
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 */
router.get('/', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { q, projectId, status, assignee, priority, type, label, cursor, limit: limitStr } = req.query;
    const limit = Math.min(parseInt(limitStr as string) || 20, 100);

    const params: unknown[] = [];
    const clauses: string[] = ['1=1'];

    if (cursor) {
      const decoded = Buffer.from(cursor as string, 'base64').toString('utf8');
      const [createdAt, id] = decoded.split('__');
      params.push(new Date(createdAt), id);
      clauses.push(`(i."createdAt" < $${params.length - 1} OR (i."createdAt" = $${params.length - 1} AND i.id < $${params.length}))`);
    }

    if (q) {
      params.push(q as string);
      clauses.push(`to_tsvector('english', i.title || ' ' || COALESCE(i.description, '')) @@ plainto_tsquery('english', $${params.length})`);
    }

    if (projectId) { params.push(projectId as string); clauses.push(`i."projectId" = $${params.length}`); }
    if (status)    { params.push(status as string);    clauses.push(`ws.name = $${params.length}`); }
    if (priority)  { params.push(priority as string);  clauses.push(`i.priority::text = $${params.length}`); }
    if (type)      { params.push(type as string);      clauses.push(`i.type::text = $${params.length}`); }
    if (label)     { params.push(label as string);     clauses.push(`$${params.length} = ANY(i.labels)`); }
    if (assignee)  { params.push(`%${assignee as string}%`); clauses.push(`u."displayName" ILIKE $${params.length}`); }

    params.push(limit + 1);

    const sql = `
      SELECT
        i.id,
        i."issueKey",
        i."projectId",
        i.type,
        i.title,
        i.description,
        i.priority,
        i."storyPoints",
        i.labels,
        i."createdAt",
        i."updatedAt",
        i."assigneeId",
        i."reporterId",
        i."sprintId",
        i."statusId",
        ws.name  AS "statusName",
        ws.color AS "statusColor",
        u."displayName" AS "assigneeName"
      FROM issues i
      JOIN workflow_statuses ws ON ws.id = i."statusId"
      LEFT JOIN users u ON u.id = i."assigneeId"
      WHERE ${clauses.join(' AND ')}
      ORDER BY i."createdAt" DESC, i.id DESC
      LIMIT $${params.length}
    `;

    const result = await pool.query(sql, params);
    const rows = result.rows;

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last
      ? Buffer.from(`${new Date(last.createdAt).toISOString()}__${last.id}`).toString('base64')
      : null;

    res.json({ items, nextCursor, hasMore });
  } catch (err) {
    next(err);
  }
});

export default router;
