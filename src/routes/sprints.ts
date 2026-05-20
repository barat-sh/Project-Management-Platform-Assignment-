import { Router, Response, NextFunction } from 'express';
import { SprintStatus } from '@prisma/client';
import { z } from 'zod';
import { AuthRequest, authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { AppError } from '../middleware/errorHandler';
import { logActivity } from '../services/activityService';
import { emitToProject } from '../websocket';
import { prisma } from '../lib/prisma';

const router = Router();

const createSprintSchema = z.object({
  name: z.string().min(1).max(100),
  goal: z.string().optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
});

const updateSprintSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  goal: z.string().optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
});

/**
 * @swagger
 * /api/projects/{id}/sprints:
 *   get:
 *     tags: [Sprints]
 *     summary: List all sprints for a project
 *     security:
 *       - bearerAuth: []
 */
router.get('/projects/:projectId/sprints', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const sprints = await prisma.sprint.findMany({
      where: { projectId: req.params.projectId as string },
      include: { _count: { select: { issues: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json(sprints);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/projects/{id}/sprints:
 *   post:
 *     tags: [Sprints]
 *     summary: Create a new sprint
 *     security:
 *       - bearerAuth: []
 */
router.post('/projects/:projectId/sprints', authenticate, validate(createSprintSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const sprint = await prisma.sprint.create({
      data: {
        projectId: req.params.projectId as string,
        name: req.body.name,
        goal: req.body.goal,
        startDate: req.body.startDate ? new Date(req.body.startDate) : undefined,
        endDate: req.body.endDate ? new Date(req.body.endDate) : undefined,
      },
    });
    res.status(201).json(sprint);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/sprints/{id}:
 *   get:
 *     tags: [Sprints]
 *     summary: Get sprint with its issues
 *     security:
 *       - bearerAuth: []
 */
router.get('/:id', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const sprint = await prisma.sprint.findUnique({
      where: { id: req.params.id as string },
      include: {
        issues: {
          include: {
            status: true,
            assignee: { select: { id: true, displayName: true } },
          },
        },
      },
    });
    if (!sprint) throw new AppError(404, 'Sprint not found');
    res.json(sprint);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/sprints/{id}:
 *   patch:
 *     tags: [Sprints]
 *     summary: Update sprint details
 *     security:
 *       - bearerAuth: []
 */
router.patch('/:id', authenticate, validate(updateSprintSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const sprint = await prisma.sprint.update({
      where: { id: req.params.id as string },
      data: {
        ...req.body,
        startDate: req.body.startDate ? new Date(req.body.startDate) : undefined,
        endDate: req.body.endDate ? new Date(req.body.endDate) : undefined,
      } as any,
    });
    emitToProject(sprint.projectId, 'sprint_updated', sprint);
    res.json(sprint);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/sprints/{id}/start:
 *   post:
 *     tags: [Sprints]
 *     summary: Start a sprint
 *     security:
 *       - bearerAuth: []
 */
router.post('/:id/start', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const sprint = await prisma.sprint.findUnique({ where: { id: req.params.id as string } });
    if (!sprint) throw new AppError(404, 'Sprint not found');
    if (sprint.status !== SprintStatus.PLANNING) throw new AppError(400, 'Sprint is not in PLANNING state');

    const activeExists = await prisma.sprint.findFirst({
      where: { projectId: sprint.projectId, status: SprintStatus.ACTIVE },
    });
    if (activeExists) throw new AppError(400, 'Another sprint is already active. Complete it before starting a new one.');

    const updated = await prisma.sprint.update({
      where: { id: req.params.id as string },
      data: {
        status: SprintStatus.ACTIVE,
        startDate: sprint.startDate || new Date(),
      },
    });

    emitToProject(sprint.projectId, 'sprint_updated', updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/sprints/{id}/complete:
 *   post:
 *     tags: [Sprints]
 *     summary: Complete a sprint. Returns incomplete issues. Optionally carry some over to a target sprint.
 *     security:
 *       - bearerAuth: []
 */
router.post('/:id/complete', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const sprint = await prisma.sprint.findUnique({
      where: { id: req.params.id as string },
      include: { issues: { include: { status: true } } },
    }) as any;
    if (!sprint) throw new AppError(404, 'Sprint not found');
    if (sprint.status !== SprintStatus.ACTIVE) throw new AppError(400, 'Only ACTIVE sprints can be completed');

    const doneIssues = sprint.issues.filter((i: any) => i.status.isFinal);
    const incompleteIssues = sprint.issues.filter((i: any) => !i.status.isFinal);
    const velocity = doneIssues.reduce((sum: any, i: any) => sum + (i.storyPoints || 0), 0);

    const { carryOverIssueIds, targetSprintId } = req.body as {
      carryOverIssueIds?: string[];
      targetSprintId?: string;
    };

    const carryOver = carryOverIssueIds?.filter((id) => incompleteIssues.find((i: any) => i.id === id)) || [];

    await prisma.$transaction(async (tx) => {
      // Mark sprint completed with velocity
      await tx.sprint.update({
        where: { id: req.params.id as string },
        data: { status: SprintStatus.COMPLETED, velocity },
      });

      if (carryOver.length > 0) {
        // Move carry-over issues to target sprint or null (backlog)
        await tx.issue.updateMany({
          where: { id: { in: carryOver } },
          data: { sprintId: targetSprintId || null },
        });
      }

      // Remaining incomplete issues go to backlog
      const toBacklog = incompleteIssues.filter((i: any) => !carryOver.includes(i.id)).map((i: any) => i.id);
      if (toBacklog.length > 0) {
        await tx.issue.updateMany({
          where: { id: { in: toBacklog } },
          data: { sprintId: null },
        });
      }
    });

    await logActivity({
      projectId: sprint.projectId,
      userId: req.userId!,
      action: 'sprint_completed',
      metadata: { sprintId: sprint.id, velocity, carried: carryOver.length, backlisted: incompleteIssues.length - carryOver.length },
    });

    emitToProject(sprint.projectId, 'sprint_updated', { id: sprint.id, status: 'COMPLETED' });

    res.json({
      sprint: { id: sprint.id, name: sprint.name },
      velocity,
      doneCount: doneIssues.length,
      incompleteIssues: incompleteIssues.map((i: any) => ({
        id: i.id,
        issueKey: i.issueKey,
        title: i.title,
        storyPoints: i.storyPoints,
        status: i.status.name,
      })),
      carriedOver: carryOver.length,
      movedToBacklog: incompleteIssues.length - carryOver.length,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/sprints/{id}/issues:
 *   post:
 *     tags: [Sprints]
 *     summary: Move an issue into this sprint
 *     security:
 *       - bearerAuth: []
 */
router.post('/:id/issues', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { issueId } = req.body;
    if (!issueId) throw new AppError(400, 'issueId is required');

    const sprint = await prisma.sprint.findUnique({ where: { id: req.params.id as string } });
    if (!sprint) throw new AppError(404, 'Sprint not found');

    const issue = await prisma.issue.update({
      where: { id: issueId },
      data: { sprintId: req.params.id as string },
    });

    emitToProject(sprint.projectId, 'issue_moved', { issueId, sprintId: req.params.id as string });
    res.json(issue);
  } catch (err) {
    next(err);
  }
});

export default router;
