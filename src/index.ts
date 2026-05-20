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

// Middlewares
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(morgan('dev'));
app.use(express.json());

// Swagger UI
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  customCss: '.swagger-ui .topbar { display: none }',
  customSiteTitle: 'PM Platform API Docs',
}));

// Routes
app.use('/api/auth', authRoutes);
app.use('/api', projectRoutes);
app.use('/api/issues', issueRoutes);
app.use('/api', issueRoutes);     // for /api/projects/:projectId/issues
app.use('/api', sprintRoutes);    // for /api/projects/:projectId/sprints + /api/sprints/:id
app.use('/api', commentRoutes);   // for /api/issues/:issueId/comments + /api/comments/:id + /api/users/:id/notifications
app.use('/api/search', searchRoutes);

// Health check
app.get('/health', (_req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// Global error handler
app.use(errorHandler);

// WebSocket
initWebSocket(server);

server.listen(config.port, () => {
  console.log(`Server running on http://localhost:${config.port}`);
  console.log(`API docs: http://localhost:${config.port}/api-docs`);
});

export { app, server };
