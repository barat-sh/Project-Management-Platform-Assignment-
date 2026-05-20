import { PrismaClient, IssueType, Priority, SprintStatus, Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import bcrypt from 'bcryptjs';
import 'dotenv/config';

const url = process.env.DATABASE_URL || '';
const pool = new Pool({
  connectionString: url,
  ssl: url.includes('sslmode=require') ? { rejectUnauthorized: false } : undefined,
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter } as any);

async function main() {
  console.log('Seeding database...');

  const passwordHash = await bcrypt.hash('password123', 10);

  const alice = await prisma.user.upsert({
    where: { email: 'alice@example.com' },
    update: {},
    create: {
      email: 'alice@example.com',
      displayName: 'Alice Johnson',
      passwordHash,
    },
  });

  const bob = await prisma.user.upsert({
    where: { email: 'bob@example.com' },
    update: {},
    create: {
      email: 'bob@example.com',
      displayName: 'Bob Chen',
      passwordHash,
    },
  });

  const project = await prisma.project.upsert({
    where: { key: 'PROJ' },
    update: {},
    create: {
      key: 'PROJ',
      name: 'Demo Project',
      description: 'A sample project for demonstrating the platform',
      ownerId: alice.id,
    },
  });

  // Default workflow statuses
  const todo = await prisma.workflowStatus.upsert({
    where: { projectId_name: { projectId: project.id, name: 'To Do' } },
    update: {},
    create: { projectId: project.id, name: 'To Do', color: '#6B7280', order: 1, isInitial: true, isFinal: false },
  });

  const inProgress = await prisma.workflowStatus.upsert({
    where: { projectId_name: { projectId: project.id, name: 'In Progress' } },
    update: {},
    create: { projectId: project.id, name: 'In Progress', color: '#3B82F6', order: 2, isInitial: false, isFinal: false },
  });

  const inReview = await prisma.workflowStatus.upsert({
    where: { projectId_name: { projectId: project.id, name: 'In Review' } },
    update: {},
    create: { projectId: project.id, name: 'In Review', color: '#F59E0B', order: 3, isInitial: false, isFinal: false },
  });

  const done = await prisma.workflowStatus.upsert({
    where: { projectId_name: { projectId: project.id, name: 'Done' } },
    update: {},
    create: { projectId: project.id, name: 'Done', color: '#10B981', order: 4, isInitial: false, isFinal: true },
  });

  // Transition rules: To Do -> In Progress -> In Review -> Done
  const transitions = [
    { fromStatusId: todo.id, toStatusId: inProgress.id, autoActions: Prisma.JsonNull },
    { fromStatusId: inProgress.id, toStatusId: inReview.id, autoActions: { assignReviewer: true } },
    { fromStatusId: inReview.id, toStatusId: done.id, autoActions: Prisma.JsonNull },
    { fromStatusId: inReview.id, toStatusId: inProgress.id, autoActions: Prisma.JsonNull },
  ];

  for (const t of transitions) {
    await prisma.workflowTransition.upsert({
      where: { projectId_fromStatusId_toStatusId: { projectId: project.id, fromStatusId: t.fromStatusId, toStatusId: t.toStatusId } },
      update: {},
      create: { projectId: project.id, ...t },
    });
  }

  // Sprint
  const sprint = await prisma.sprint.upsert({
    where: { id: 'seed-sprint-1' },
    update: {},
    create: {
      id: 'seed-sprint-1',
      projectId: project.id,
      name: 'Sprint 1',
      goal: 'Ship user authentication and core CRUD',
      status: SprintStatus.ACTIVE,
      startDate: new Date('2024-01-15'),
      endDate: new Date('2024-01-29'),
    },
  });

  // Issues
  let issueCounter = 1;
  const makeKey = () => `PROJ-${issueCounter++}`;

  const epic = await prisma.issue.upsert({
    where: { issueKey: 'PROJ-1' },
    update: {},
    create: {
      issueKey: makeKey(),
      projectId: project.id,
      type: IssueType.EPIC,
      title: 'User Authentication System',
      description: 'Implement full user authentication including OAuth and JWT',
      statusId: inProgress.id,
      priority: Priority.HIGH,
      reporterId: alice.id,
      assigneeId: alice.id,
      storyPoints: 21,
      labels: ['auth', 'backend'],
    },
  });

  await prisma.issue.upsert({
    where: { issueKey: 'PROJ-2' },
    update: {},
    create: {
      issueKey: makeKey(),
      projectId: project.id,
      type: IssueType.STORY,
      title: 'Add user authentication via OAuth',
      description: 'Implement OAuth 2.0 login flow with Google provider',
      statusId: inProgress.id,
      priority: Priority.HIGH,
      reporterId: bob.id,
      assigneeId: alice.id,
      sprintId: sprint.id,
      parentId: epic.id,
      storyPoints: 5,
      labels: ['auth', 'backend'],
    },
  });

  await prisma.issue.upsert({
    where: { issueKey: 'PROJ-3' },
    update: {},
    create: {
      issueKey: makeKey(),
      projectId: project.id,
      type: IssueType.TASK,
      title: 'Set up JWT middleware',
      description: 'Create Express middleware to verify JWT tokens on protected routes',
      statusId: todo.id,
      priority: Priority.MEDIUM,
      reporterId: alice.id,
      assigneeId: bob.id,
      sprintId: sprint.id,
      parentId: epic.id,
      storyPoints: 3,
      labels: ['auth'],
    },
  });

  await prisma.issue.upsert({
    where: { issueKey: 'PROJ-4' },
    update: {},
    create: {
      issueKey: makeKey(),
      projectId: project.id,
      type: IssueType.BUG,
      title: 'Fix token expiry not being enforced',
      description: 'JWT tokens are not expiring correctly on the backend',
      statusId: todo.id,
      priority: Priority.HIGHEST,
      reporterId: bob.id,
      sprintId: sprint.id,
      storyPoints: 2,
      labels: ['auth', 'bug'],
    },
  });

  await prisma.issue.upsert({
    where: { issueKey: 'PROJ-5' },
    update: {},
    create: {
      issueKey: makeKey(),
      projectId: project.id,
      type: IssueType.STORY,
      title: 'Implement project board view',
      description: 'Build the board API that returns issues grouped by status',
      statusId: done.id,
      priority: Priority.MEDIUM,
      reporterId: alice.id,
      assigneeId: alice.id,
      sprintId: sprint.id,
      storyPoints: 5,
      labels: ['backend'],
    },
  });

  console.log('Seed complete.');
  console.log('Login credentials: alice@example.com / password123 | bob@example.com / password123');
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); await pool.end(); });
