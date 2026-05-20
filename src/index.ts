import 'dotenv/config';
import express from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import swaggerUi from 'swagger-ui-express';

import { config } from './config';
import { errorHandler } from './middleware/errorHandler';
import { initWebSocket } from './websocket';
import { swaggerSpec } from './swagger';

import authRoutes from './routes/auth';
import projectRoutes from './routes/projects';
import issueRoutes from './routes/issues';
import sprintRoutes from './routes/sprints';
import commentRoutes from './routes/comments';
import searchRoutes from './routes/search';

const app = express();
const server = http.createServer(app);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(morgan('dev'));
app.use(express.json());

app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  customCss: '.swagger-ui .topbar { display: none }',
  customSiteTitle: 'PM Platform API Docs',
}));

// Auth
app.use('/api/auth', authRoutes);

// Projects: POST /, GET /:id, GET /:id/board, GET /:id/workflow, GET /:id/activity, GET /:id/presence
// Also project-scoped sub-resources: /:id/issues, /:id/sprints, /:id/workflow/*
app.use('/api/projects', projectRoutes);
// Issue routes scoped to project: POST|GET /api/projects/:projectId/issues
app.use('/api/projects', issueRoutes);
// Sprint routes scoped to project: GET|POST /api/projects/:projectId/sprints
app.use('/api/projects', sprintRoutes);

// Individual resource routes
// Issues: GET|PATCH|DELETE /:id, POST /:id/transitions, POST|DELETE /:id/watch, GET /:id/comments, POST /:id/comments
app.use('/api/issues', issueRoutes);
app.use('/api/issues', commentRoutes);

// Sprints: GET|PATCH /:id, POST /:id/start, POST /:id/complete, POST /:id/issues
app.use('/api/sprints', sprintRoutes);

// Comments: PATCH|DELETE /:id
app.use('/api/comments', commentRoutes);

// Users: GET /:userId/notifications, PATCH /:userId/notifications/:nid
app.use('/api/users', commentRoutes);

// Search
app.use('/api/search', searchRoutes);

app.get('/health', (_req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

app.use(errorHandler);

initWebSocket(server);

server.listen(config.port, () => {
  console.log(`Server running on http://localhost:${config.port}`);
  console.log(`API docs: http://localhost:${config.port}/api-docs`);
});

export { app, server };
