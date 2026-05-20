import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthRequest, authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { AppError } from '../middleware/errorHandler';
import { logActivity } from '../services/activityService';
import { notifyWatchers, createNotification } from '../services/notificationService';
import { validateTransition, executeAutoActions } from '../services/workflowEngine';
import { emitToProject } from '../websocket';
import { prisma } from '../lib/prisma';

const router = Router();

const createIssueSchema = z.object({
  type: z.enum(['EPIC', 'STORY', 'TASK', 'BUG', 'SUBTASK']).default('TASK'),
  title: z.string().min(1).max(500),
  description: z.string().optional(),
  priority: z.enum(['LOWEST', 'LOW', 'MEDIUM', 'HIGH', 'HIGHEST']).default('MEDIUM'),
  assigneeId: z.string().uuid().optional(),
  sprintId: z.string().uuid().optional(),
  parentId: z.string().uuid().optional(),
  storyPoints: z.number().int().min(0).max(100).optional(),
  labels: z.array(z.string()).default([]),
  customFields: z.record(z.string(), z.unknown()).optional(),
});

const updateIssueSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().optional(),
  priority: z.enum(['LOWEST', 'LOW', 'MEDIUM', 'HIGH', 'HIGHEST']).optional(),
  assigneeId: z.string().uuid().nullable().optional(),
  sprintId: z.string().uuid().nullable().optional(),
  parentId: z.string().uuid().nullable().optional(),
  storyPoints: z.number().int().min(0).max(100).nullable().optional(),
  labels: z.array(z.string()).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  version: z.number().int(),
});

/**
 * @swagger
 * /api/projects/{id}/issues:
 *   post:
 *     tags: [Issues]
 *     summary: Create a new issue in a project
 *     security:
 *       - bearerAuth: []
 */
router.post('/projects/:projectId/issues', authenticate, validate(createIssueSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = req.params.projectId as string;

    const project = await prisma.project.findUnique({ where: { id: projectId } });
    if (!project) throw new AppError(404, 'Project not found');

    const initialStatus = await prisma.workflowStatus.findFirst({
      where: { projectId, isInitial: true },
      orderBy: { order: 'asc' },
    });
    if (!initialStatus) throw new AppError(400, 'Project has no initial status configured');

    // Generate issueKey: PROJ-N
    const count = await prisma.issue.count({ where: { projectId } });
    const issueKey = `${project.key}-${count + 1}`;

    const issue = await prisma.issue.create({
      data: {
        issueKey,
        projectId,
        statusId: initialStatus.id,
        reporterId: req.userId!,
        ...req.body,
      } as any,
      include: {
        status: true,
        assignee: { select: { id: true, displayName: true } },
        reporter: { select: { id: true, displayName: true } },
      },
    });

    await logActivity({
      projectId,
      userId: req.userId!,
      action: 'issue_created',
      issueId: issue.id,
      metadata: { issueKey, type: issue.type },
    });

    emitToProject(projectId, 'issue_created', issue);

    // Auto-watch: assignee and reporter
    await prisma.issueWatcher.createMany({
      data: [
        { issueId: issue.id, userId: req.userId! },
        ...(issue.assigneeId && issue.assigneeId !== req.userId ? [{ issueId: issue.id, userId: issue.assigneeId }] : []),
      ],
      skipDuplicates: true,
    });

    if (issue.assigneeId && issue.assigneeId !== req.userId) {
      await createNotification({
        userId: issue.assigneeId,
        type: 'assignment',
        message: `You were assigned to ${issueKey}: ${issue.title}`,
        issueId: issue.id,
      });
    }

    res.status(201).json(issue);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/projects/{id}/issues:
 *   get:
 *     tags: [Issues]
 *     summary: List issues in a project with optional filters
 *     security:
 *       - bearerAuth: []
 */
router.get('/projects/:projectId/issues', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { status, assigneeId, priority, sprintId, type, cursor, limit: limitStr } = req.query;
    const limit = Math.min(parseInt(limitStr as string) || 20, 100);

    const where: Record<string, unknown> = { projectId: req.params.projectId as string };
    if (status) where.status = { name: status };
    if (assigneeId) where.assigneeId = assigneeId;
    if (priority) where.priority = priority;
    if (sprintId) where.sprintId = sprintId;
    if (type) where.type = type;

    let cursorWhere = {};
    if (cursor) {
      const decoded = Buffer.from(cursor as string, 'base64').toString('utf8');
      const [createdAt, id] = decoded.split('__');
      cursorWhere = {
        OR: [
          { createdAt: { lt: new Date(createdAt) } },
          { createdAt: new Date(createdAt), id: { lt: id } },
        ],
      };
    }

    const issues = await prisma.issue.findMany({
      where: { ...where, ...cursorWhere },
      include: {
        status: true,
        assignee: { select: { id: true, displayName: true, avatarUrl: true } },
        reporter: { select: { id: true, displayName: true } },
        _count: { select: { comments: true, children: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const hasMore = issues.length > limit;
    const items = hasMore ? issues.slice(0, limit) : issues;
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
 * /api/issues/{id}:
 *   get:
 *     tags: [Issues]
 *     summary: Get a single issue by ID
 *     security:
 *       - bearerAuth: []
 */
router.get('/:id', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const issue = await prisma.issue.findUnique({
      where: { id: req.params.id as string },
      include: {
        status: true,
        assignee: { select: { id: true, displayName: true, avatarUrl: true } },
        reporter: { select: { id: true, displayName: true } },
        sprint: { select: { id: true, name: true, status: true } },
        parent: { select: { id: true, issueKey: true, title: true } },
        children: { select: { id: true, issueKey: true, title: true, type: true, status: true } },
        watchers: { include: { user: { select: { id: true, displayName: true } } } },
        _count: { select: { comments: true } },
      },
    });
    if (!issue) throw new AppError(404, 'Issue not found');
    res.json(issue);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/issues/{id}:
 *   patch:
 *     tags: [Issues]
 *     summary: Update issue fields (optimistic locking via version)
 *     security:
 *       - bearerAuth: []
 */
router.patch('/:id', authenticate, validate(updateIssueSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { version, ...updates } = req.body;

    // Optimistic locking — only update if version matches
    const existing = await prisma.issue.findUnique({ where: { id: req.params.id as string } });
    if (!existing) throw new AppError(404, 'Issue not found');
    if (existing.version !== version) {
      throw new AppError(409, 'Conflict: issue was modified by another user', {
        currentVersion: existing.version,
        yourVersion: version,
      });
    }

    const issue = await prisma.issue.update({
      where: { id: req.params.id as string },
      data: { ...updates, version: { increment: 1 } } as any,
      include: {
        status: true,
        assignee: { select: { id: true, displayName: true } },
        reporter: { select: { id: true, displayName: true } },
      },
    });

    // Log each changed field
    const changedFields = Object.keys(updates) as (keyof typeof updates)[];
    for (const field of changedFields) {
      const oldVal = existing[field as keyof typeof existing];
      const newVal = updates[field as keyof typeof updates];
      if (oldVal !== newVal) {
        await logActivity({
          projectId: issue.projectId,
          userId: req.userId!,
          action: 'issue_updated',
          issueId: issue.id,
          fieldChanged: field as string,
          oldValue: String(oldVal ?? ''),
          newValue: String(newVal ?? ''),
        });
      }
    }

    emitToProject(issue.projectId, 'issue_updated', issue);
    await notifyWatchers(issue.id, req.userId!, 'issue_updated', `${issue.issueKey} was updated`);

    res.json(issue);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/issues/{id}:
 *   delete:
 *     tags: [Issues]
 *     summary: Delete an issue
 *     security:
 *       - bearerAuth: []
 */
router.delete('/:id', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const issue = await prisma.issue.findUnique({ where: { id: req.params.id as string } });
    if (!issue) throw new AppError(404, 'Issue not found');
    await prisma.issue.delete({ where: { id: req.params.id as string } });
    emitToProject(issue.projectId, 'issue_updated', { id: req.params.id as string, deleted: true });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/issues/{id}/transitions:
 *   post:
 *     tags: [Issues]
 *     summary: Transition issue to a new status
 *     security:
 *       - bearerAuth: []
 */
router.post('/:id/transitions', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { statusId } = req.body;
    if (!statusId) throw new AppError(400, 'statusId is required');

    const issue = await prisma.issue.findUnique({ where: { id: req.params.id as string } });
    if (!issue) throw new AppError(404, 'Issue not found');

    const transition = await validateTransition(issue, statusId);
    const autoUpdates = await executeAutoActions(issue, transition, req.userId!);

    const updated = await prisma.issue.update({
      where: { id: req.params.id as string },
      data: { statusId, ...autoUpdates, version: { increment: 1 } } as any,
      include: {
        status: true,
        assignee: { select: { id: true, displayName: true } },
      },
    });

    await logActivity({
      projectId: issue.projectId,
      userId: req.userId!,
      action: 'status_changed',
      issueId: issue.id,
      fieldChanged: 'status',
      oldValue: issue.statusId,
      newValue: statusId,
    });

    emitToProject(issue.projectId, 'issue_moved', updated);
    await notifyWatchers(issue.id, req.userId!, 'status_changed', `${issue.issueKey} moved to ${updated.status.name}`);

    res.json(updated);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/issues/{id}/watch:
 *   post:
 *     tags: [Issues]
 *     summary: Watch an issue
 *     security:
 *       - bearerAuth: []
 */
router.post('/:id/watch', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await prisma.issueWatcher.upsert({
      where: { issueId_userId: { issueId: req.params.id as string, userId: req.userId! } },
      update: {},
      create: { issueId: req.params.id as string, userId: req.userId! },
    });
    res.json({ watching: true });
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/issues/{id}/watch:
 *   delete:
 *     tags: [Issues]
 *     summary: Unwatch an issue
 *     security:
 *       - bearerAuth: []
 */
router.delete('/:id/watch', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await prisma.issueWatcher.deleteMany({
      where: { issueId: req.params.id as string, userId: req.userId! },
    });
    res.json({ watching: false });
  } catch (err) {
    next(err);
  }
});

export default router;
