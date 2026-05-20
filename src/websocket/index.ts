import { Server as HttpServer } from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { prisma } from '../lib/prisma';

let io: SocketIOServer;

// In-memory presence store: projectId -> Map<socketId, { userId, displayName }>
const presence = new Map<string, Map<string, { userId: string; displayName: string }>>();

export function initWebSocket(server: HttpServer) {
  io = new SocketIOServer(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
  });

  // JWT auth on handshake
  io.use((socket: Socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) return next(new Error('Authentication required'));
    try {
      const payload = jwt.verify(token as string, config.jwtSecret) as { userId: string; email: string };
      (socket as any).userId = payload.userId;
      (socket as any).email = payload.email;
      return next();
    } catch {
      return next(new Error('Invalid token'));
    }
  });

  io.on('connection', async (socket: Socket) => {
    const userId = (socket as any).userId as string;
    let user = { id: userId, displayName: 'Unknown' };
    try {
      const dbUser = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, displayName: true } });
      if (dbUser) user = dbUser;
    } catch {}

    // Join a project room — client sends { projectId }
    socket.on('join_project', ({ projectId }: { projectId: string }) => {
      socket.join(`project:${projectId}`);
      if (!presence.has(projectId)) presence.set(projectId, new Map());
      presence.get(projectId)!.set(socket.id, { userId: user.id, displayName: user.displayName });
      io.to(`project:${projectId}`).emit('presence_update', { projectId, users: getPresence(projectId) });
    });

    // Join an issue room — client sends { issueId }
    socket.on('join_issue', ({ issueId }: { issueId: string }) => {
      socket.join(`issue:${issueId}`);
    });

    // Missed event replay — client sends { projectId, since: ISO timestamp }
    socket.on('replay_events', async ({ projectId, since }: { projectId: string; since: string }) => {
      try {
        const logs = await prisma.activityLog.findMany({
          where: { projectId, createdAt: { gt: new Date(since) } },
          orderBy: { createdAt: 'asc' },
          take: 200,
        });
        socket.emit('replay_events_response', { projectId, events: logs });
      } catch {}
    });

    socket.on('leave_project', ({ projectId }: { projectId: string }) => {
      socket.leave(`project:${projectId}`);
      presence.get(projectId)?.delete(socket.id);
      io.to(`project:${projectId}`).emit('presence_update', { projectId, users: getPresence(projectId) });
    });

    socket.on('disconnect', () => {
      for (const [projectId, users] of presence.entries()) {
        if (users.has(socket.id)) {
          users.delete(socket.id);
          io.to(`project:${projectId}`).emit('presence_update', { projectId, users: getPresence(projectId) });
        }
      }
    });
  });

  return io;
}

export function emitToProject(projectId: string, event: string, data: unknown) {
  if (io) {
    io.to(`project:${projectId}`).emit(event, data);
  }
}

export function emitToIssue(issueId: string, event: string, data: unknown) {
  if (io) {
    io.to(`issue:${issueId}`).emit(event, data);
  }
}

export function getPresence(projectId: string): { userId: string; displayName: string }[] {
  const room = presence.get(projectId);
  if (!room) return [];
  const seen = new Set<string>();
  const result: { userId: string; displayName: string }[] = [];
  for (const entry of room.values()) {
    if (!seen.has(entry.userId)) {
      seen.add(entry.userId);
      result.push(entry);
    }
  }
  return result;
}

export function getIO() {
  return io;
}
