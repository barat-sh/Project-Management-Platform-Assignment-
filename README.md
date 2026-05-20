# Project Management Platform

A Jira-like project management backend built with Node.js, TypeScript, Express, PostgreSQL, and Prisma. Supports issue tracking, configurable workflow engines, sprint management, real-time WebSocket updates, and full-text search.

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────┐
│                        Clients                          │
│          REST API consumers + WebSocket clients         │
└────────────────────────┬────────────────────────────────┘
                         │ HTTP + WS
┌────────────────────────▼────────────────────────────────┐
│                   Express Server                        │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐  │
│  │  Routes  │ │  Auth    │ │  Zod     │ │ Morgan   │  │
│  │ (REST)   │ │  (JWT)   │ │ Validate │ │ Logging  │  │
│  └────┬─────┘ └──────────┘ └──────────┘ └──────────┘  │
│       │                                                  │
│  ┌────▼─────────────────────────────────────────────┐  │
│  │                   Services                        │  │
│  │  WorkflowEngine  ActivityService  Notifications  │  │
│  └────┬─────────────────────────────────────────────┘  │
│       │                                                  │
│  ┌────▼──────────┐  ┌─────────────────────────────┐    │
│  │  Prisma ORM   │  │   Socket.io WebSocket Server │    │
│  │  (adapter-pg) │  │   Rooms + Presence + Replay  │    │
│  └────┬──────────┘  └─────────────────────────────┘    │
└───────┼─────────────────────────────────────────────────┘
        │
┌───────▼─────────────────────────────────────────────────┐
│              PostgreSQL Database                        │
│  Issues · Projects · Sprints · Users · ActivityLog     │
│  WorkflowStatus · WorkflowTransition · Notifications   │
└─────────────────────────────────────────────────────────┘
```

### Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Language | TypeScript | Type safety catches bugs at compile time, not runtime |
| Framework | Express | Minimal, widely understood, easy to reason about |
| ORM | Prisma v7 | Auto-generated types, clean migrations, readable schema definition |
| Database | PostgreSQL | ACID transactions, built-in `tsvector` full-text search, JSONB for custom fields |
| Real-time | Socket.io | WebSocket with automatic reconnect, room-based broadcasting, event replay |
| Auth | JWT (stateless) | No session storage needed; works across horizontal scaling |
| Concurrency | Optimistic locking | `version` field on Issue; PATCH returns 409 if version mismatches — no DB-level locks needed |
| Search | PostgreSQL `tsvector` + GIN index | No extra infra (Elasticsearch); fast enough for demo/production small-to-mid scale |
| Pagination | Cursor-based (createdAt + id) | Stable under concurrent inserts, no offset drift |
| Docker | docker-compose | One-command local dev with postgres |
| Docs | Swagger (OpenAPI 3.0) | Interactive docs, meets deliverable requirement |

---

## Database Schema (ERD)

```
User ─────────────── Project ──── CustomFieldDef
  │                     │
  ├── assignedIssues     ├── WorkflowStatus ──┐
  ├── reportedIssues     ├── WorkflowTransition (fromStatus → toStatus + autoActions JSON)
  ├── comments           ├── Sprint ──── Issue (many)
  ├── activityLogs       └── ActivityLog
  ├── notifications
  └── watchedIssues (IssueWatcher)

Issue
  ├── type: EPIC | STORY | TASK | BUG | SUBTASK
  ├── parent/children (self-relation)
  ├── statusId → WorkflowStatus
  ├── sprintId → Sprint
  ├── version (optimistic lock counter)
  ├── customFields: JSONB
  ├── labels: String[]
  ├── comments → Comment (threaded via parentId)
  ├── watchers → IssueWatcher
  └── activityLogs → ActivityLog

ActivityLog
  ├── action: issue_created | issue_updated | status_changed | comment_added | sprint_completed
  ├── fieldChanged, oldValue, newValue (for field-level audit)
  └── metadata: JSONB
```

### Indexes
- `issues(project_id, status_id)` — board queries
- `issues(project_id, sprint_id)` — sprint board queries
- `issues(assignee_id)` — "my issues" queries
- `issues(project_id, created_at DESC)` — pagination
- `activity_logs(issue_id)` — issue history
- `activity_logs(project_id, created_at DESC)` — activity feed
- `notifications(user_id, read, created_at DESC)` — inbox queries
- Full-text GIN index on `issues(to_tsvector('english', title || description))` — search

---

## Setup Instructions

### Prerequisites
- Docker & Docker Compose
- Node.js 20+ (for local dev without Docker)
- Git

### Option A: Docker (Recommended)

```bash
git clone https://github.com/barat-sh/Project-Management-Platform-Assignment-.git
cd Project-Management-Platform-Assignment-

# Copy environment file
cp .env.example .env

# Start everything (postgres + app)
docker-compose up -d

# Run migrations
docker exec pm_app npx prisma migrate dev --name init

# Seed demo data
docker exec pm_app npm run prisma:seed

# Visit API docs
open http://localhost:3000/api-docs
```

### Option B: Local Dev

```bash
git clone https://github.com/barat-sh/Project-Management-Platform-Assignment-.git
cd Project-Management-Platform-Assignment-

npm install

# Start only postgres
docker-compose up -d postgres

# Create .env
cp .env.example .env
# Edit DATABASE_URL if needed (default: postgresql://postgres:postgres@localhost:5432/project_mgmt)

# Run migrations + seed
npx prisma migrate dev --name init
npm run prisma:seed

# Start dev server with hot reload
npm run dev

# Visit
open http://localhost:3000/api-docs
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/project_mgmt` | PostgreSQL connection string |
| `JWT_SECRET` | `dev-secret-change-in-production` | JWT signing secret |
| `JWT_EXPIRES_IN` | `7d` | Token expiry |
| `PORT` | `3000` | Server port |
| `NODE_ENV` | `development` | Environment |

### Seed Credentials
```
alice@example.com / password123  (project owner)
bob@example.com   / password123  (team member)
```

---

## API Documentation

Interactive docs available at: `http://localhost:3000/api-docs`

### Authentication

All endpoints (except `/api/auth/register` and `/api/auth/login`) require:
```
Authorization: Bearer <jwt_token>
```

### Endpoints

#### Auth
| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/auth/register` | Register new user |
| POST | `/api/auth/login` | Login, returns JWT |
| GET | `/api/auth/me` | Get current user |

#### Projects
| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/projects` | Create project (auto-creates default workflow) |
| GET | `/api/projects/:id` | Get project details |
| GET | `/api/projects/:id/board` | Board state — issues grouped by status column |
| GET | `/api/projects/:id/workflow` | Get statuses + transition rules |
| POST | `/api/projects/:id/workflow/statuses` | Add workflow status |
| POST | `/api/projects/:id/workflow/transitions` | Add transition rule |
| GET | `/api/projects/:id/activity` | Paginated activity feed (cursor-based) |
| GET | `/api/projects/:id/presence` | Who's currently viewing this board |

#### Issues
| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/projects/:id/issues` | Create issue (auto-assigns issueKey like PROJ-5) |
| GET | `/api/projects/:id/issues` | List issues with filters |
| GET | `/api/issues/:id` | Get issue with children, watchers, sprint |
| PATCH | `/api/issues/:id` | Update fields — requires `version` for optimistic lock |
| DELETE | `/api/issues/:id` | Delete issue |
| POST | `/api/issues/:id/transitions` | Transition status — returns 422 on invalid transition |
| POST | `/api/issues/:id/watch` | Watch issue |
| DELETE | `/api/issues/:id/watch` | Unwatch issue |

#### Sprints
| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/projects/:id/sprints` | List sprints |
| POST | `/api/projects/:id/sprints` | Create sprint |
| GET | `/api/sprints/:id` | Get sprint with issues |
| PATCH | `/api/sprints/:id` | Update sprint |
| POST | `/api/sprints/:id/start` | Start sprint (only one active at a time) |
| POST | `/api/sprints/:id/complete` | Complete sprint — returns incomplete items + velocity |
| POST | `/api/sprints/:id/issues` | Move issue into sprint |

#### Comments & Collaboration
| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/issues/:id/comments` | Threaded comments (paginated) |
| POST | `/api/issues/:id/comments` | Add comment (`@[Name](userId)` for mentions) |
| PATCH | `/api/comments/:id` | Edit comment (author only) |
| DELETE | `/api/comments/:id` | Delete comment (author only) |
| GET | `/api/users/:id/notifications` | Get in-app notifications |
| PATCH | `/api/users/:id/notifications/:nid` | Mark notification read |

#### Search
| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/search` | Full-text + structured search with cursor pagination |

Query params: `q`, `projectId`, `status`, `assignee`, `priority`, `type`, `label`, `cursor`, `limit`

---

## WebSocket API

Connect with Socket.io at `ws://localhost:3000` — authenticate via handshake:

```js
const socket = io('http://localhost:3000', {
  auth: { token: '<jwt_token>' }
});

// Join a project room to receive board events
socket.emit('join_project', { projectId: 'your-project-id' });

// Listen for events
socket.on('issue_created',  (issue) => { /* ... */ });
socket.on('issue_updated',  (issue) => { /* ... */ });
socket.on('issue_moved',    (data)  => { /* ... */ });
socket.on('comment_added',  (data)  => { /* ... */ });
socket.on('sprint_updated', (sprint)=> { /* ... */ });
socket.on('presence_update',(data)  => { /* active users on board */ });

// Replay missed events after reconnect
socket.emit('replay_events', {
  projectId: 'your-project-id',
  since: '2024-01-15T10:00:00Z'
});
socket.on('replay_events_response', ({ events }) => { /* ... */ });
```

---

## Key Scenarios

### Scenario 1: Concurrent Issue Updates
Two users update the same issue simultaneously.

```bash
# User A gets issue (version: 1)
GET /api/issues/abc → { ..., version: 1 }

# User B also gets issue (version: 1)
GET /api/issues/abc → { ..., version: 1 }

# User A updates (succeeds, version becomes 2)
PATCH /api/issues/abc  { assigneeId: "...", version: 1 } → 200

# User B updates (fails — version mismatch)
PATCH /api/issues/abc  { priority: "HIGH", version: 1 } → 409 Conflict
{ "error": "Conflict: issue was modified by another user", "currentVersion": 2, "yourVersion": 1 }

# User B re-fetches and retries with version: 2 → succeeds
```
Both changes ultimately apply. WebSocket broadcasts each successful update to all board viewers.

### Scenario 2: Sprint Completion with Carry-Over
```bash
POST /api/sprints/sprint-1/complete
{
  "carryOverIssueIds": ["issue-2", "issue-3"],
  "targetSprintId": "sprint-2"
}

→ 200 {
  "velocity": 8,
  "doneCount": 3,
  "incompleteIssues": [...],
  "carriedOver": 2,
  "movedToBacklog": 1
}
```

### Scenario 3: Workflow Violation
```bash
POST /api/issues/abc/transitions
{ "statusId": "done-status-id" }   # skipping In Progress → In Review

→ 422 Unprocessable Entity
{
  "error": "Transition not allowed",
  "details": {
    "currentStatus": "todo-status-id",
    "allowedTransitions": [
      { "statusId": "in-progress-id", "statusName": "In Progress" }
    ]
  }
}
```

---

## Trade-offs & What I'd Do With More Time

### What I optimised for
- **Correctness over completeness** — the workflow engine, optimistic locking, and sprint carry-over are fully correct
- **Clean code over features** — each layer has one job (routes → services → Prisma)
- **PostgreSQL native features** — `tsvector` for search, JSONB for custom fields, no extra infra

### Trade-offs made
- **No rate limiting** — would add `express-rate-limit` with Redis for production
- **In-memory presence** — works for single-node; would move to Redis Pub/Sub for multi-instance
- **No test suite** — would add Jest + supertest integration tests against a test DB
- **No refresh tokens** — JWT only; would add refresh token rotation for production auth
- **Search is PostgreSQL only** — Elasticsearch would be better at scale (10M+ issues), but adds operational overhead not justified for this scope

### With more time
1. **Test suite** — Jest integration tests for every endpoint, especially workflow edge cases
2. **Redis** — presence tracking, event pub/sub for horizontal scaling, rate limiting
3. **Email notifications** — SendGrid for @mention and assignment emails
4. **Bulk operations** — bulk move issues between sprints, bulk status transitions
5. **Webhooks** — outbound webhooks for CI/CD integrations (e.g., auto-close issue on PR merge)
6. **Role-based access control** — project roles (owner, member, viewer) enforced per endpoint
7. **File attachments** — S3 integration for issue attachments
8. **Dashboard/metrics API** — burndown chart data, cycle time, lead time per project

---

## Project Structure

```
├── prisma/
│   ├── schema.prisma          # All database models
│   └── seed.ts                # Demo data seeder
├── prisma.config.ts           # Prisma v7 adapter config
├── src/
│   ├── config/index.ts        # Environment config
│   ├── lib/prisma.ts          # Shared Prisma client (singleton)
│   ├── middleware/
│   │   ├── auth.ts            # JWT verification
│   │   ├── errorHandler.ts    # Global error handler
│   │   └── validate.ts        # Zod request body validation
│   ├── routes/
│   │   ├── auth.ts            # Register, login, /me
│   │   ├── projects.ts        # Projects, board, workflow, activity, presence
│   │   ├── issues.ts          # Issues CRUD, transitions, watchers
│   │   ├── sprints.ts         # Sprints CRUD, start, complete, carry-over
│   │   ├── comments.ts        # Comments, notifications
│   │   └── search.ts          # Full-text + structured search
│   ├── services/
│   │   ├── workflowEngine.ts  # Transition validation + auto-actions
│   │   ├── activityService.ts # Activity log writes
│   │   └── notificationService.ts # In-app notifications
│   ├── websocket/index.ts     # Socket.io server, presence, replay
│   ├── swagger/index.ts       # OpenAPI spec config
│   └── index.ts               # App entry point
├── docker-compose.yml
├── Dockerfile
└── .env.example
```
