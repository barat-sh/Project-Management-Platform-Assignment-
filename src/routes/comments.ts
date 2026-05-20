import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthRequest, authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { AppError } from '../middleware/errorHandler';
import { logActivity } from '../services/activityService';
import { createNotification, notifyWatchers } from '../services/notificationService';
import { emitToProject } from '../websocket';
import { prisma } from '../lib/prisma';

const router = Router();

const createCommentSchema = z.object({
  body: z.string().min(1).max(10000),
  parentId: z.string().uuid().optional(),
});

const updateCommentSchema = z.object({
  body: z.string().min(1).max(10000),
});

function extractMentions(body: string): string[] {
  const matches = body.match(/@\[([^\]]+)\]\(([^)]+)\)/g) || [];
  return matches.map((m) => {
    const idMatch = m.match(/\(([^)]+)\)/);
    return idMatch ? idMatch[1] : '';
  }).filter(Boolean);
}

/**
 * @swagger
 * /api/issues/{id}/comments:
 *   get:
 *     tags: [Comments]
 *     summary: List comments on an issue (threaded)
 *     security:
 *       - bearerAuth: []
 */
router.get('/issues/:issueId/comments', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const cursor = req.query.cursor as string | undefined;

    let cursorWhere = {};
    if (cursor) {
      const decoded = Buffer.from(cursor, 'base64').toString('utf8');
      const [createdAt, id] = decoded.split('__');
      cursorWhere = { createdAt: { gt: new Date(createdAt) }, id: { gt: id } };
    }

    const comments = await prisma.comment.findMany({
      where: { issueId: req.params.issueId as string, parentId: null, ...cursorWhere },
      include: {
        author: { select: { id: true, displayName: true, avatarUrl: true } },
        replies: {
          include: { author: { select: { id: true, displayName: true, avatarUrl: true } } },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
      take: limit + 1,
    });

    const hasMore = comments.length > limit;
    const items = hasMore ? comments.slice(0, limit) : comments;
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
 * /api/issues/{id}/comments:
 *   post:
 *     tags: [Comments]
 *     summary: Add a comment to an issue
 *     security:
 *       - bearerAuth: []
 */
router.post('/issues/:issueId/comments', authenticate, validate(createCommentSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const issue = await prisma.issue.findUnique({ where: { id: req.params.issueId as string } });
    if (!issue) throw new AppError(404, 'Issue not found');

    const mentions = extractMentions(req.body.body);

    const comment = await prisma.comment.create({
      data: {
        issueId: req.params.issueId as string,
        authorId: req.userId!,
        body: req.body.body,
        parentId: req.body.parentId,
        mentions,
      },
      include: {
        author: { select: { id: true, displayName: true, avatarUrl: true } },
      },
    });

    await logActivity({
      projectId: issue.projectId,
      userId: req.userId!,
      action: 'comment_added',
      issueId: issue.id,
      metadata: { commentId: comment.id },
    });

    emitToProject(issue.projectId, 'comment_added', { issueId: issue.id, comment });

    // Notify mentioned users
    for (const mentionedUserId of mentions) {
      if (mentionedUserId !== req.userId) {
        await createNotification({
          userId: mentionedUserId,
          type: 'mention',
          message: `You were mentioned in a comment on ${issue.issueKey}`,
          issueId: issue.id,
        });
      }
    }

    await notifyWatchers(issue.id, req.userId!, 'comment_added', `New comment on ${issue.issueKey}`);

    res.status(201).json(comment);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/comments/{id}:
 *   patch:
 *     tags: [Comments]
 *     summary: Edit a comment
 *     security:
 *       - bearerAuth: []
 */
router.patch('/comments/:id', authenticate, validate(updateCommentSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const comment = await prisma.comment.findUnique({ where: { id: req.params.id as string } });
    if (!comment) throw new AppError(404, 'Comment not found');
    if (comment.authorId !== req.userId) throw new AppError(403, 'You can only edit your own comments');

    const updated = await prisma.comment.update({
      where: { id: req.params.id as string },
      data: { body: req.body.body },
      include: { author: { select: { id: true, displayName: true } } },
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/comments/{id}:
 *   delete:
 *     tags: [Comments]
 *     summary: Delete a comment
 *     security:
 *       - bearerAuth: []
 */
router.delete('/comments/:id', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const comment = await prisma.comment.findUnique({ where: { id: req.params.id as string } });
    if (!comment) throw new AppError(404, 'Comment not found');
    if (comment.authorId !== req.userId) throw new AppError(403, 'You can only delete your own comments');
    await prisma.comment.delete({ where: { id: req.params.id as string } });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/users/{id}/notifications:
 *   get:
 *     tags: [Notifications]
 *     summary: Get notifications for a user
 *     security:
 *       - bearerAuth: []
 */
router.get('/users/:userId/notifications', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if ((req.params.userId as string) !== req.userId) throw new AppError(403, 'Forbidden');
    const notifications = await prisma.notification.findMany({
      where: { userId: req.params.userId as string },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    res.json(notifications);
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/users/{id}/notifications/{nid}:
 *   patch:
 *     tags: [Notifications]
 *     summary: Mark a notification as read
 *     security:
 *       - bearerAuth: []
 */
router.patch('/users/:userId/notifications/:nid', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if ((req.params.userId as string) !== req.userId) throw new AppError(403, 'Forbidden');
    const notification = await prisma.notification.update({
      where: { id: req.params.nid as string },
      data: { read: true },
    });
    res.json(notification);
  } catch (err) {
    next(err);
  }
});

export default router;
