import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthRequest, authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { AppError } from '../middleware/errorHandler';
import { logActivity } from '../services/activityService';
import { prisma } from '../lib/prisma';

const router = Router();

const createProjectSchema = z.object({
  key: z.string().min(2).max(10).transform(v => v.toUpperCase()).pipe(z.string().regex(/^[A-Z][A-Z0-9]*$/, 'Key must start with a letter and contain only letters/numbers')),
  name: z.string().min(1).max(100),
  description: z.string().optional(),
});

const DEFAULT_STATUSES = [
  { name: 'To Do', color: '#6B7280', order: 1, isInitial: true, isFinal: false },
  { name: 'In Progress', color: '#3B82F6', order: 2, isInitial: false, isFinal: false },
  { name: 'In Review', color: '#F59E0B', order: 3, isInitial: false, isFinal: false },
  { name: 'Done', color: '#10B981', order: 4, isInitial: false, isFinal: true },
];

/**
 * @swagger
 * /api/projects:
 *   post:
 *     tags: [Projects]
 *     summary: Create a new project
 *     security:
 *       - bearerAuth: []
 */
router.post('/', authenticate, validate(createProjectSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { key, name, description } = req.body;

    const project = await prisma.project.create({
      data: {
        key,
        name,
        description,
        ownerId: req.userId!,
      },
    });

    // Auto-create default workflow
    const statuses = await prisma.$transaction(
      DEFAULT_STATUSES.map((s) => prisma.workflowStatus.create({ data: { ...s, projectId: project.id } }))
    );

    // Default transitions: linear flow
    const [todo, inProgress, inReview, done] = statuses;
    await prisma.workflowTransition.createMany({
      data: [
        { projectId: project.id, fromStatusId: todo.id, toStatusId: inProgress.id },
        { projectId: project.id, fromStatusId: inProgress.id, toStatusId: inReview.id, autoActions: { assignReviewer: true } },
        { projectId: project.id, fromStatusId: inReview.id, toStatusId: done.id },
        { projectId: project.id, fromStatusId: inReview.id, toStatusId: inProgress.id },
      ],
    });

    res.status(201).json({ ...project, workflow: statuses });
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/projects/{id}:
 *   get:
 *     tags: [Projects]
 *     summary: Get project details
 *     security:
 *       - bearerAuth: []
 */
router.get('/:id', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const project = await prisma.project.findUnique({
      where: { id: req.params.id as string },
      include: {
        owner: { select: { id: true, displayName: true, email: true } },
        workflowStatuses: { orderBy: { order: 'asc' } },
      },
    });
    if (!project) throw new AppError(404, 'Project not found');
    res.json(project);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/projects/{id}/board:
 *   get:
 *     tags: [Projects]
 *     summary: Get board state — issues grouped by status
 *     security:
 *       - bearerAuth: []
 */
router.get('/:id/board', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { sprintId } = req.query;

    const statuses = await prisma.workflowStatus.findMany({
      where: { projectId: req.params.id as string },
      orderBy: { order: 'asc' },
    });

    const issues = await prisma.issue.findMany({
      where: {
        projectId: req.params.id as string,
        ...(sprintId ? { sprintId: sprintId as string } : {}),
      },
      include: {
        assignee: { select: { id: true, displayName: true, avatarUrl: true } },
        reporter: { select: { id: true, displayName: true } },
        status: true,
        _count: { select: { comments: true, children: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const columns = statuses.map((s) => ({
      status: s,
      issues: issues.filter((i) => i.statusId === s.id),
    }));

    res.json({ projectId: req.params.id as string, columns });
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/projects/{id}/workflow:
 *   get:
 *     tags: [Projects]
 *     summary: Get workflow statuses and transitions
 *     security:
 *       - bearerAuth: []
 */
router.get('/:id/workflow', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const statuses = await prisma.workflowStatus.findMany({
      where: { projectId: req.params.id as string },
      orderBy: { order: 'asc' },
    });
    const transitions = await prisma.workflowTransition.findMany({
      where: { projectId: req.params.id as string },
      include: {
        fromStatus: { select: { id: true, name: true } },
        toStatus: { select: { id: true, name: true } },
      },
    });
    res.json({ statuses, transitions });
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/projects/{id}/workflow/statuses:
 *   post:
 *     tags: [Projects]
 *     summary: Add a new workflow status
 *     security:
 *       - bearerAuth: []
 */
router.post('/:id/workflow/statuses', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { name, color, order, isInitial, isFinal } = req.body;
    const status = await prisma.workflowStatus.create({
      data: { projectId: req.params.id as string, name, color: color || '#6B7280', order, isInitial: !!isInitial, isFinal: !!isFinal },
    });
    res.status(201).json(status);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/projects/{id}/workflow/transitions:
 *   post:
 *     tags: [Projects]
 *     summary: Add a workflow transition rule
 *     security:
 *       - bearerAuth: []
 */
router.post('/:id/workflow/transitions', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { fromStatusId, toStatusId, autoActions } = req.body;
    const transition = await prisma.workflowTransition.create({
      data: { projectId: req.params.id as string, fromStatusId, toStatusId, autoActions: autoActions || null },
    });
    res.status(201).json(transition);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/projects/{id}/activity:
 *   get:
 *     tags: [Projects]
 *     summary: Paginated activity feed for a project
 *     security:
 *       - bearerAuth: []
 */
router.get('/:id/activity', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const cursor = req.query.cursor as string | undefined;

    let cursorCondition = {};
    if (cursor) {
      const decoded = Buffer.from(cursor, 'base64').toString('utf8');
      const [createdAt, id] = decoded.split('__');
      cursorCondition = {
        OR: [
          { createdAt: { lt: new Date(createdAt) } },
          { createdAt: new Date(createdAt), id: { lt: id } },
        ],
      };
    }

    const logs = await prisma.activityLog.findMany({
      where: { projectId: req.params.id as string, ...cursorCondition },
      include: {
        user: { select: { id: true, displayName: true } },
        issue: { select: { id: true, issueKey: true, title: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const hasMore = logs.length > limit;
    const items = hasMore ? logs.slice(0, limit) : logs;
    const nextCursor = hasMore
      ? Buffer.from(`${items[items.length - 1].createdAt.toISOString()}__${items[items.length - 1].id}`).toString('base64')
      : null;

    res.json({ items, nextCursor, hasMore });
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/projects/{id}/presence:
 *   get:
 *     tags: [Projects]
 *     summary: Get users currently viewing this project board
 *     security:
 *       - bearerAuth: []
 */
router.get('/:id/presence', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { getPresence } = await import('../websocket');
    const users = getPresence(req.params.id as string);
    res.json({ projectId: req.params.id as string, activeUsers: users });
  } catch (err) {
    next(err);
  }
});

export default router;
