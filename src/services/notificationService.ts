import { prisma } from '../lib/prisma';

export async function createNotification(params: {
  userId: string;
  type: string;
  message: string;
  issueId?: string;
}) {
  return prisma.notification.create({ data: params });
}

export async function notifyWatchers(
  issueId: string,
  excludeUserId: string,
  type: string,
  message: string
) {
  const watchers = await prisma.issueWatcher.findMany({ where: { issueId } });
  const toNotify = watchers.filter((w) => w.userId !== excludeUserId);

  if (toNotify.length === 0) return;

  await prisma.notification.createMany({
    data: toNotify.map((w) => ({
      userId: w.userId,
      type,
      message,
      issueId,
    })),
  });
}
