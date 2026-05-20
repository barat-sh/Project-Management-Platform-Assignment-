import { prisma } from '../lib/prisma';

export async function logActivity(params: {
  projectId: string;
  userId: string;
  action: string;
  issueId?: string;
  fieldChanged?: string;
  oldValue?: string;
  newValue?: string;
  metadata?: Record<string, unknown>;
}) {
  return prisma.activityLog.create({ data: params as any });
}
