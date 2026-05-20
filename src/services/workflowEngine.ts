import { Issue, WorkflowTransition } from '@prisma/client';
import { AppError } from '../middleware/errorHandler';
import { prisma } from '../lib/prisma';

export async function validateTransition(issue: Issue, toStatusId: string): Promise<WorkflowTransition> {
  const transition = await prisma.workflowTransition.findUnique({
    where: {
      projectId_fromStatusId_toStatusId: {
        projectId: issue.projectId,
        fromStatusId: issue.statusId,
        toStatusId,
      },
    },
  });

  if (!transition) {
    const allowed = await prisma.workflowTransition.findMany({
      where: { projectId: issue.projectId, fromStatusId: issue.statusId },
      include: { toStatus: true },
    });

    throw new AppError(422, 'Transition not allowed', {
      currentStatus: issue.statusId,
      allowedTransitions: allowed.map((t) => ({
        statusId: t.toStatusId,
        statusName: t.toStatus.name,
      })),
    });
  }

  return transition;
}

export async function executeAutoActions(
  issue: Issue,
  transition: WorkflowTransition,
  actingUserId: string
): Promise<Partial<Issue>> {
  const actions = transition.autoActions as Record<string, unknown> | null;
  if (!actions) return {};

  const updates: Partial<Issue> = {};

  // Auto-assign reviewer when moved to In Review
  if (actions.assignReviewer && !issue.assigneeId) {
    const member = await prisma.user.findFirst({
      where: { id: { not: issue.reporterId } },
    });
    if (member) {
      updates.assigneeId = member.id;
    }
  }

  return updates;
}
