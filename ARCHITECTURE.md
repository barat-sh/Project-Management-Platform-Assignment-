# Architecture & Full Dataflow Guide

> Complete reference for the Project Management Platform — how every component is built, why, and exactly what happens for each request.

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Technology Choices](#2-technology-choices)
3. [Repository Structure](#3-repository-structure)
4. [Database Schema (ERD)](#4-database-schema-erd)
5. [Request Lifecycle](#5-request-lifecycle)
6. [Module Deep Dives](#6-module-deep-dives)
7. [Dataflow: Every Key Scenario](#7-dataflow-every-key-scenario)
8. [WebSocket Protocol](#8-websocket-protocol)
9. [How to Use the Application (Start to End)](#9-how-to-use-the-application-start-to-end)
10. [API Reference](#10-api-reference)
11. [Running Tests](#11-running-tests)

---

## 1. System Overview

```
┌──────────────────────────────────────────────────────────────────────┐
│                          CLIENTS                                     │
│   REST API consumers (Postman, frontend, mobile)                     │
│   WebSocket clients (browsers, real-time dashboards)                 │
└──────────────────┬───────────────────────────────┬───────────────────┘
                   │ HTTP                           │ WebSocket (ws://)
┌──────────────────▼───────────────────────────────▼───────────────────┐
│                     Express HTTP Server + Socket.IO                  │
│                                                                      │
│  ┌─────────────────── Middleware Chain ──────────────────────────┐   │
│  │  Helmet (security headers)                                    │   │
│  │  CORS (cross-origin)                                          │   │
│  │  Morgan (request logging)                                     │   │
│  │  express.json (body parsing)                                  │   │
│  │  authenticate (JWT verification — per route)                  │   │
│  │  validate (Zod schema — per route)                            │   │
│  └───────────────────────────────────────────────────────────────┘   │
│                                                                      │
│  ┌───────────── Route Handlers ──────────────────────────────────┐   │
│  │  /api/auth        → auth.ts                                   │   │
│  │  /api/projects    → projects.ts + issues.ts + sprints.ts      │   │
│  │  /api/issues      → issues.ts + comments.ts                   │   │
│  │  /api/sprints     → sprints.ts                                │   │
│  │  /api/comments    → comments.ts                               │   │
│  │  /api/users       → comments.ts (notifications sub-resource)  │   │
│  │  /api/search      → search.ts                                 │   │
│  │  /api-docs        → Swagger UI                                │   │
│  └───────────────────────────────────────────────────────────────┘   │
│                                                                      │
│  ┌───────────── Services ────────────────────────────────────────┐   │
│  │  workflowEngine.ts   — transition rules + auto-actions        │   │
│  │  activityService.ts  — audit log writes                       │   │
│  │  notificationService.ts — fan-out notifications               │   │
│  └───────────────────────────────────────────────────────────────┘   │
│                                                                      │
│  ┌───────────── WebSocket (Socket.IO) ───────────────────────────┐   │
│  │  JWT auth on handshake                                        │   │
│  │  In-memory presence map                                       │   │
│  │  Room-based event broadcasting                                │   │
│  │  Missed-event replay via ActivityLog                          │   │
│  └───────────────────────────────────────────────────────────────┘   │
└─────────────────────────────┬────────────────────────────────────────┘
                              │ Prisma v7 + adapter-pg
┌─────────────────────────────▼────────────────────────────────────────┐
│                  PostgreSQL 17 (Aiven managed)                       │
│                                                                      │
│   users · projects · workflow_statuses · workflow_transitions        │
│   issues · sprints · comments · activity_logs                        │
│   notifications · issue_watchers · custom_field_defs                 │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 2. Technology Choices

| Layer | Choice | Why |
|---|---|---|
| **Runtime** | Node.js 20 | Non-blocking I/O ideal for high-concurrency WebSocket + REST |
| **Language** | TypeScript | Compile-time safety across the entire stack; Prisma types are generated from schema |
| **Framework** | Express v5 | Minimal, well-understood, no magic; easy to explain architecture decisions |
| **ORM** | Prisma v7 | Schema-first, auto-generated TS types, clean migration system, adapter pattern for pg |
| **DB adapter** | `@prisma/adapter-pg` + `pg` | Prisma v7 requires explicit adapter; allows SSL configuration for managed DB |
| **Database** | PostgreSQL 17 | ACID transactions, built-in `tsvector` full-text search, JSONB, array types, GIN indexes |
| **Real-time** | Socket.IO 4 | WebSocket with auto-reconnect fallback, room abstraction, presence tracking |
| **Auth** | JWT + bcryptjs | Stateless auth works across horizontal scaling; no session storage needed |
| **Concurrency** | Optimistic locking (`version` int) | No row-level locks needed; 409 on conflict is clear; client retry is simple |
| **Search** | PostgreSQL `tsvector` + GIN | Zero extra infra; `plainto_tsquery` handles natural language queries |
| **Pagination** | Cursor-based (createdAt + id) | Stable under concurrent inserts; offset pagination drifts under heavy write load |
| **Validation** | Zod | Composable, coercion built-in, integrates naturally with TypeScript types |
| **Docs** | Swagger (OpenAPI 3.0) | Interactive UI for testing without Postman; meets assignment deliverable |

---

## 3. Repository Structure

```
project-management-platform/
│
├── prisma/
│   ├── schema.prisma          ← Single source of truth for DB structure
│   ├── seed.ts                ← Demo data loader
│   └── migrations/
│       └── 20260520183642_init/migration.sql
│
├── prisma.config.ts           ← Prisma v7 adapter config (pg Pool + SSL)
│
├── src/
│   ├── index.ts               ← App bootstrap: middleware, routes, WS, listen
│   │
│   ├── config/
│   │   └── index.ts           ← Single env-var config object
│   │
│   ├── lib/
│   │   └── prisma.ts          ← Singleton Prisma client (shared across all routes)
│   │
│   ├── middleware/
│   │   ├── auth.ts            ← JWT Bearer verification → attaches userId to req
│   │   ├── errorHandler.ts    ← Global error boundary (AppError + Prisma codes)
│   │   └── validate.ts        ← Zod middleware factory
│   │
│   ├── routes/
│   │   ├── auth.ts            ← register · login · /me
│   │   ├── projects.ts        ← project CRUD · board · workflow · activity · presence
│   │   ├── issues.ts          ← issue CRUD · transitions · watch · list-by-project
│   │   ├── sprints.ts         ← sprint CRUD · start · complete · issue-move · list-by-project
│   │   ├── comments.ts        ← comments · notifications (mounted on 3 prefixes)
│   │   └── search.ts          ← raw-pg full-text + filter search
│   │
│   ├── services/
│   │   ├── workflowEngine.ts  ← validateTransition · executeAutoActions
│   │   ├── activityService.ts ← logActivity helper
│   │   └── notificationService.ts ← createNotification · notifyWatchers
│   │
│   ├── websocket/
│   │   └── index.ts           ← Socket.IO server · rooms · presence · replay
│   │
│   └── swagger/
│       └── index.ts           ← swagger-jsdoc config (reads JSDoc from routes)
│
├── test/
│   └── run-tests.sh           ← Aggressive bash test suite (80+ assertions)
│
├── docker-compose.yml         ← postgres + app containers
├── Dockerfile                 ← Multi-stage build
├── .env.example               ← Environment variable template
├── nodemon.json               ← Dev watch config
├── tsconfig.json
└── README.md
```

---

## 4. Database Schema (ERD)

```
┌──────────┐         ┌────────────────┐       ┌──────────────────────┐
│  User    │────────▶│    Project     │──────▶│  CustomFieldDef      │
│──────────│  owns   │────────────────│       │──────────────────────│
│ id (PK)  │         │ id (PK)        │       │ id · projectId · name│
│ email    │◀────────│ key (unique)   │       │ fieldType · options  │
│ displayN │ reports │ name           │       └──────────────────────┘
│ passHash │         │ description    │
│ avatarUrl│         │ ownerId (FK)   │──┐
└──────────┘         └────────────────┘  │
    │  │                     │           │ 1
    │  │      ┌──────────────┘           ▼ N
    │  │      │         ┌────────────────────────┐
    │  │      │         │    WorkflowStatus       │
    │  │      │         │────────────────────────│
    │  │      │         │ id · projectId (FK)     │
    │  │      │         │ name · color · order    │
    │  │      │         │ isInitial · isFinal     │
    │  │      │         └────────────┬───────────┘
    │  │      │                      │
    │  │      │    ┌─────────────────┴──────────┐
    │  │      │    │  WorkflowTransition         │
    │  │      │    │───────────────────────────  │
    │  │      │    │ id · projectId (FK)          │
    │  │      │    │ fromStatusId (FK) ──────────▶ WorkflowStatus
    │  │      │    │ toStatusId (FK)  ──────────▶ WorkflowStatus
    │  │      │    │ autoActions (JSON)           │
    │  │      │    └────────────────────────────┘
    │  │      │
    │  │      │    ┌──────────────────────────────────────────────┐
    │  │      └───▶│                  Issue                        │
    │  │           │──────────────────────────────────────────────│
    │  │           │ id (PK)                                       │
    │  │           │ issueKey  (e.g. PROJ-42, unique)              │
    │  │           │ projectId (FK → Project)                      │
    │  │           │ type      EPIC|STORY|TASK|BUG|SUBTASK         │
    │  │           │ title · description                           │
    │  │           │ statusId  (FK → WorkflowStatus)               │
    │  │           │ priority  LOWEST|LOW|MEDIUM|HIGH|HIGHEST      │
    │  │           │ assigneeId (FK → User, nullable)              │
    │  │           │ reporterId (FK → User)                        │
    │  │           │ sprintId  (FK → Sprint, nullable)             │
    │  │           │ parentId  (FK → Issue self-ref, nullable)     │
    │  │           │ storyPoints (int, nullable)                   │
    │  │           │ labels    (String[])                          │
    │  │           │ customFields (JSONB, nullable)                │
    │  │           │ version   (int, default 1) ← OPTIMISTIC LOCK  │
    │  │           │ createdAt · updatedAt                         │
    │  │           └──────────────┬───────────────────────────────┘
    │  │                          │ self-ref (parentId)
    │  │                          │ children[]
    │  │                          │
    │  │           ┌──────────────▼──────────┐    ┌──────────────┐
    │  │           │       Comment            │    │   Sprint     │
    │  │           │─────────────────────────│    │──────────────│
    │  │           │ id · issueId (FK)        │    │ id (PK)      │
    │  └──────────▶│ authorId (FK → User)     │    │ projectId FK │
    │              │ body · parentId (thread) │    │ name · goal  │
    │              │ mentions (String[])      │    │ status       │
    │              │ createdAt · updatedAt    │    │   PLANNING   │
    │              └─────────────────────────┘    │   ACTIVE     │
    │                                             │   COMPLETED  │
    │              ┌──────────────────────────┐   │ startDate    │
    │              │      ActivityLog          │   │ endDate      │
    │              │──────────────────────────│   │ velocity     │
    │              │ id · projectId (FK)       │   └──────────────┘
    │              │ issueId (FK, nullable)    │
    └─────────────▶│ userId (FK → User)        │
                   │ action (string)           │
                   │ fieldChanged              │
                   │ oldValue · newValue       │
                   │ metadata (JSONB)          │
                   │ createdAt                 │
                   └──────────────────────────┘

   ┌─────────────────┐      ┌──────────────────┐
   │  Notification   │      │  IssueWatcher    │
   │─────────────────│      │──────────────────│
   │ id              │      │ issueId (FK) ┐   │
   │ userId (FK)     │      │ userId  (FK) ┘   │
   │ type · message  │      │   (composite PK) │
   │ issueId (FK)    │      └──────────────────┘
   │ read (bool)     │
   │ createdAt       │
   └─────────────────┘
```

### Key Indexes

| Table | Index | Purpose |
|---|---|---|
| `issues` | `(projectId, statusId)` | Board queries — group by column |
| `issues` | `(projectId, sprintId)` | Sprint board filter |
| `issues` | `assigneeId` | "My issues" filter |
| `issues` | `(projectId, createdAt DESC)` | Paginated issue list |
| `activity_logs` | `issueId` | Issue history queries |
| `activity_logs` | `(projectId, createdAt DESC)` | Activity feed |
| `notifications` | `(userId, read, createdAt DESC)` | Inbox queries |
| `comments` | `issueId` | Comment list per issue |
| Full-text | GIN on `tsvector(title \|\| description)` | Search without Elasticsearch |

---

## 5. Request Lifecycle

Every REST request flows through this exact pipeline:

```
Client
  │
  ▼
Express app.use() middleware chain
  1. helmet()         — sets X-Content-Type-Options, X-Frame-Options, etc.
  2. cors()           — allows all origins (tighten in production)
  3. morgan('dev')    — logs "POST /api/issues 201 45ms"
  4. express.json()   — parses body to req.body
  │
  ▼
Route match  (e.g. POST /api/projects/:projectId/issues)
  │
  ▼
authenticate(req, res, next)             ← middleware/auth.ts
  - Reads Authorization: Bearer <token>
  - jwt.verify(token, JWT_SECRET)
  - Attaches req.userId, req.userEmail
  - 401 if missing or expired
  │
  ▼
validate(schema)(req, res, next)         ← middleware/validate.ts  (if applied)
  - schema.safeParse(req.body)
  - 400 + fieldErrors if invalid
  - Replaces req.body with parsed/coerced data
  │
  ▼
Route handler (async function)
  - Business logic
  - Calls prisma.* for DB reads/writes
  - Calls services (workflowEngine, activityService, notificationService)
  - Calls emitToProject() for WebSocket broadcast
  - res.json(result)
  │
  ▼
errorHandler(err, req, res, next)        ← middleware/errorHandler.ts
  - AppError → res.status(statusCode).json({ error, details })
  - Prisma P2002 (unique) → 409
  - Prisma P2025 (not found) → 404
  - Anything else → 500
```

---

## 6. Module Deep Dives

### 6.1 Workflow Engine (`src/services/workflowEngine.ts`)

The workflow engine is a **table-driven state machine**. Allowed transitions are stored as rows in `WorkflowTransition`, not hardcoded.

```
validateTransition(issue, toStatusId):
  1. SELECT from WorkflowTransition WHERE projectId=? AND fromStatusId=issue.statusId AND toStatusId=?
  2. If no row → fetch all allowed transitions from current status
  3. Throw AppError(422) with { currentStatus, allowedTransitions[] }
  4. Return transition row (includes autoActions JSON)

executeAutoActions(issue, transition, actingUserId):
  1. Parse transition.autoActions JSON
  2. If { assignReviewer: true } AND issue has no assignee:
     → Find any user ≠ reporter → set assigneeId
  3. Return partial issue updates to merge into the UPDATE
```

**Adding a new auto-action:** Add a key to the `autoActions` JSON on the transition row, handle it in `executeAutoActions`. No code changes to the engine itself.

### 6.2 Optimistic Locking

Every `Issue` row has an integer `version` field (default: 1).

```
PATCH /api/issues/:id   { ...fields, version: N }

1. Fetch existing issue
2. If existing.version ≠ N → 409 { error, currentVersion, yourVersion }
3. UPDATE issues SET ...fields, version = version + 1 WHERE id = ?
4. Broadcast issue_updated via WebSocket
```

Two users can update different fields simultaneously. The second writer gets a 409, re-fetches (gets version N+1), and retries — both changes are preserved.

### 6.3 Sprint State Machine

```
PLANNING ──start──▶ ACTIVE ──complete──▶ COMPLETED
                                │
                    complete() logic:
                    1. Identify done issues (status.isFinal = true)
                    2. velocity = SUM(storyPoints of done issues)
                    3. Accept carryOverIssueIds[] + optional targetSprintId
                    4. In a single transaction:
                       - sprint.status = COMPLETED, sprint.velocity = N
                       - carried issues: sprintId = targetSprintId
                       - remaining incomplete: sprintId = NULL (backlog)
```

One active sprint per project is enforced: `start()` checks for any existing ACTIVE sprint.

### 6.4 Notification Fan-out

```
Any mutation (comment, status change, assignment) triggers:

notifyWatchers(issueId, actingUserId, type, message):
  1. SELECT all IssueWatcher WHERE issueId = ?
  2. Filter out actingUserId (don't notify yourself)
  3. notification.createMany({ data: watchers.map(...) })

Mention extraction in comments:
  regex: /@\[([^\]]+)\]\(([^)]+)\)/g
  format: @[Display Name](userId)
  → createNotification for each mentioned userId
```

Auto-watch: reporter and assignee are added to `IssueWatcher` on issue creation.

### 6.5 Search Architecture

Search uses PostgreSQL's built-in full-text engine rather than Elasticsearch:

```sql
-- Full-text condition (when q= is provided)
to_tsvector('english', i.title || ' ' || COALESCE(i.description, ''))
  @@ plainto_tsquery('english', $1)

-- plainto_tsquery handles:
--   "user auth"  → 'user' & 'auth'
--   "login page" → 'login' & 'page'
--   Stemming: "authentication" matches "auth"
```

Structured filters (`priority`, `type`, `status`, `label`, `assignee`) are appended as parameterized WHERE clauses. Cursor pagination uses `(createdAt DESC, id DESC)` for stable ordering.

**Why not Elasticsearch?** For <10M issues on a single-tenant project, PG full-text performs well enough. Switching to Elasticsearch only requires changing this one file.

---

## 7. Dataflow: Every Key Scenario

### 7.1 User Creates an Issue

```
POST /api/projects/:projectId/issues
Body: { type, title, description, priority, assigneeId?, storyPoints, labels }

1. authenticate → req.userId = alice
2. validate(createIssueSchema) → coerce defaults (type=TASK, priority=MEDIUM)
3. prisma.project.findUnique(projectId) → verify project exists
4. prisma.workflowStatus.findFirst({ isInitial: true }) → get "To Do" status
5. prisma.issue.count({ projectId }) → current count = 4
6. issueKey = "PROJ-5"
7. prisma.issue.create({ issueKey, statusId: todo.id, reporterId: alice, ...body })
8. logActivity({ action: 'issue_created', issueId, projectId, userId: alice })
9. emitToProject(projectId, 'issue_created', issue)
   → Socket.IO room 'project:PROJ_ID' receives event
10. issueWatcher.createMany([reporter, assignee]) — auto-watch
11. if assigneeId ≠ alice → createNotification(assigneeId, 'assignment', 'You were assigned...')
12. res.status(201).json(issue)
```

### 7.2 Workflow Transition (Scenario 3)

```
POST /api/issues/:id/transitions
Body: { statusId: "done-uuid" }  ← issue is currently "To Do"

1. authenticate → req.userId = alice
2. prisma.issue.findUnique(id) → issue { statusId: "todo-uuid" }
3. workflowEngine.validateTransition(issue, "done-uuid")
   a. SELECT WorkflowTransition WHERE projectId=P AND fromStatusId="todo-uuid" AND toStatusId="done-uuid"
   b. Row NOT found
   c. SELECT all transitions WHERE fromStatusId="todo-uuid" → [{ toStatus: "In Progress" }]
   d. THROW AppError(422, "Transition not allowed", { allowedTransitions: [{ statusId, statusName }] })
4. errorHandler catches → res.status(422).json({ error, details })

Valid path (To Do → In Progress):
3. validateTransition finds row → returns transition { autoActions: null }
4. executeAutoActions → no actions, returns {}
5. prisma.issue.update({ statusId: "inprog-uuid", version: { increment: 1 } })
6. logActivity({ action: 'status_changed', fieldChanged: 'status', oldValue, newValue })
7. emitToProject(projectId, 'issue_moved', updatedIssue)
8. notifyWatchers(issueId, alice, 'status_changed', 'PROJ-5 moved to In Progress')
9. res.json(updatedIssue)
```

### 7.3 Concurrent Update (Scenario 1)

```
State: Issue version = 3

User A (PATCH): { title: "New title", version: 3 }
  1. fetchExisting → version=3 ✓ match
  2. UPDATE SET title=..., version=4
  3. 200 OK

User B (PATCH, simultaneous): { priority: "HIGH", version: 3 }
  1. fetchExisting → version=4 ✗ mismatch
  2. THROW AppError(409, "Conflict", { currentVersion: 4, yourVersion: 3 })
  3. 409 Conflict

User B (retry): { priority: "HIGH", version: 4 }
  1. fetchExisting → version=4 ✓ match
  2. UPDATE SET priority=HIGH, version=5
  3. 200 OK — both changes applied
```

### 7.4 Sprint Completion with Carry-Over (Scenario 2)

```
POST /api/sprints/:id/complete
Body: { carryOverIssueIds: ["story-uuid"], targetSprintId: "sprint2-uuid" }

Sprint has 4 issues:
  - PROJ-2 (STORY,  status=Done,        storyPoints=5)  ← DONE
  - PROJ-3 (TASK,   status=In Progress, storyPoints=3)  ← INCOMPLETE
  - PROJ-4 (BUG,    status=In Review,   storyPoints=2)  ← INCOMPLETE (carryOver)
  - PROJ-5 (SUBTASK,status=To Do,       storyPoints=1)  ← INCOMPLETE → backlog

1. fetch sprint with issues (including status.isFinal)
2. doneIssues = [PROJ-2]
3. incompleteIssues = [PROJ-3, PROJ-4, PROJ-5]
4. velocity = 5 (only done story points)
5. carryOver = ["PROJ-4-uuid"] (intersect with incompleteIssues)

6. $transaction:
   a. sprint.update { status: COMPLETED, velocity: 5 }
   b. issue.updateMany { id in ["PROJ-4-uuid"] } SET sprintId = "sprint2-uuid"
   c. issue.updateMany { id in ["PROJ-3-uuid","PROJ-5-uuid"] } SET sprintId = null

7. logActivity { action: 'sprint_completed', velocity: 5, carried: 1, backlogged: 2 }
8. emitToProject(projectId, 'sprint_updated', { id, status: 'COMPLETED' })

Response:
{
  "velocity": 5,
  "doneCount": 1,
  "incompleteIssues": [
    { "issueKey": "PROJ-3", "title": "...", "storyPoints": 3, "status": "In Progress" },
    { "issueKey": "PROJ-4", "title": "...", "storyPoints": 2, "status": "In Review" },
    { "issueKey": "PROJ-5", "title": "...", "storyPoints": 1, "status": "To Do" }
  ],
  "carriedOver": 1,
  "movedToBacklog": 2
}
```

### 7.5 Real-time Board Update

```
Browser A watching project board:
  socket.emit('join_project', { projectId: 'P' })
  → added to Socket.IO room 'project:P'
  → presence map['P']['socketId-A'] = { userId, displayName }
  → io.to('project:P').emit('presence_update', { users: [...] })

Browser B makes a change (PATCH /api/issues/:id):
  → route handler completes DB write
  → emitToProject('P', 'issue_updated', updatedIssue)
  → Socket.IO delivers to all sockets in room 'project:P'

Browser A receives:
  socket.on('issue_updated', (issue) => {
    // Update issue card in board column
  })

Browser A reconnects after network drop:
  socket.emit('replay_events', { projectId: 'P', since: '2024-01-15T10:00:00Z' })
  → server: SELECT activity_logs WHERE projectId=P AND createdAt > since
  → socket.emit('replay_events_response', { events: [...] })
```

---

## 8. WebSocket Protocol

### Connection

```javascript
const socket = io('http://localhost:3000', {
  auth: { token: 'your-jwt-token' }
});
```

### Client → Server Events

| Event | Payload | Description |
|---|---|---|
| `join_project` | `{ projectId }` | Subscribe to project board events |
| `join_issue` | `{ issueId }` | Subscribe to issue-level events |
| `leave_project` | `{ projectId }` | Unsubscribe from project |
| `replay_events` | `{ projectId, since: ISO }` | Request missed events since timestamp |

### Server → Client Events

| Event | Payload | Triggered by |
|---|---|---|
| `issue_created` | full issue object | POST /api/projects/:id/issues |
| `issue_updated` | full issue object | PATCH /api/issues/:id |
| `issue_moved` | full issue or `{ issueId, sprintId }` | POST /api/issues/:id/transitions, sprint moves |
| `comment_added` | `{ issueId, comment }` | POST /api/issues/:id/comments |
| `sprint_updated` | sprint object or partial | sprint start/complete/patch |
| `presence_update` | `{ projectId, users: [{userId, displayName}] }` | join/leave/disconnect |
| `replay_events_response` | `{ projectId, events: ActivityLog[] }` | replay_events request |

---

## 9. How to Use the Application (Start to End)

### Step 1: Start the Server

```bash
# Clone & install
git clone https://github.com/barat-sh/Project-Management-Platform-Assignment-.git
cd Project-Management-Platform-Assignment-
npm install

# Configure environment
cp .env.example .env
# Edit .env: set DATABASE_URL, JWT_SECRET

# Run DB migration + seed
NODE_TLS_REJECT_UNAUTHORIZED=0 npx prisma migrate dev --name init \
  --url "your-db-url"
NODE_TLS_REJECT_UNAUTHORIZED=0 npx ts-node prisma/seed.ts

# Start server
NODE_TLS_REJECT_UNAUTHORIZED=0 npm run dev
```

Server runs at `http://localhost:3000`
Swagger UI at `http://localhost:3000/api-docs`

---

### Step 2: Register & Login

```bash
# Register
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email":"you@example.com","displayName":"Your Name","password":"pass1234"}'

# Response: { "token": "eyJ...", "user": { "id": "...", ... } }

# Login
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"you@example.com","password":"pass1234"}'

# Save token → TOKEN=eyJ...
```

All subsequent requests need: `Authorization: Bearer $TOKEN`

---

### Step 3: Create a Project

```bash
curl -X POST http://localhost:3000/api/projects \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"MYAPP","name":"My Application","description":"Building something great"}'

# Response includes:
# - project.id (save as PROJECT_ID)
# - workflow: array of 4 default statuses (To Do, In Progress, In Review, Done)
```

The default workflow is created automatically. Transitions are:
- To Do → In Progress
- In Progress → In Review (auto-assigns reviewer if unassigned)
- In Review → Done
- In Review → In Progress (revert for rework)

---

### Step 4: Customize the Workflow (Optional)

```bash
# Get current workflow
curl http://localhost:3000/api/projects/$PROJECT_ID/workflow \
  -H "Authorization: Bearer $TOKEN"

# Add a custom status
curl -X POST http://localhost:3000/api/projects/$PROJECT_ID/workflow/statuses \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"QA Testing","color":"#8B5CF6","order":5}'

# Save STATUS_QA_ID from response

# Allow transition: In Review → QA Testing
curl -X POST http://localhost:3000/api/projects/$PROJECT_ID/workflow/transitions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"fromStatusId\":\"$STATUS_REVIEW_ID\",\"toStatusId\":\"$STATUS_QA_ID\"}"
```

---

### Step 5: Create Issues

```bash
# Create an Epic
curl -X POST http://localhost:3000/api/projects/$PROJECT_ID/issues \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "EPIC",
    "title": "User Authentication System",
    "priority": "HIGH",
    "storyPoints": 21,
    "labels": ["auth", "backend"]
  }'
# Save EPIC_ID

# Create a Story under the Epic
curl -X POST http://localhost:3000/api/projects/$PROJECT_ID/issues \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"type\": \"STORY\",
    \"title\": \"Login with email and password\",
    \"priority\": \"HIGH\",
    \"storyPoints\": 5,
    \"parentId\": \"$EPIC_ID\",
    \"assigneeId\": \"$OTHER_USER_ID\"
  }"
# Save STORY_ID

# Create a Bug
curl -X POST http://localhost:3000/api/projects/$PROJECT_ID/issues \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"BUG","title":"Token not expiring correctly","priority":"HIGHEST","storyPoints":2}'
```

---

### Step 6: Move Issues Through the Workflow

```bash
# Get workflow status IDs first
WORKFLOW=$(curl -s http://localhost:3000/api/projects/$PROJECT_ID/workflow \
  -H "Authorization: Bearer $TOKEN")

# Try invalid transition (To Do → Done) — returns 422
curl -X POST http://localhost:3000/api/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$STATUS_DONE_ID\"}"
# → 422: { "error": "Transition not allowed", "details": { "allowedTransitions": [...] } }

# Valid transition: To Do → In Progress
curl -X POST http://localhost:3000/api/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$STATUS_INPROGRESS_ID\"}"
```

---

### Step 7: Sprint Planning

```bash
# Create a sprint
curl -X POST http://localhost:3000/api/projects/$PROJECT_ID/sprints \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Sprint 1",
    "goal": "Ship authentication MVP",
    "startDate": "2024-01-15T00:00:00Z",
    "endDate": "2024-01-29T00:00:00Z"
  }'
# Save SPRINT_ID

# Add issues to sprint
curl -X POST http://localhost:3000/api/sprints/$SPRINT_ID/issues \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"issueId\":\"$STORY_ID\"}"

# Start the sprint
curl -X POST http://localhost:3000/api/sprints/$SPRINT_ID/start \
  -H "Authorization: Bearer $TOKEN"

# Complete the sprint (with carry-over)
curl -X POST http://localhost:3000/api/sprints/$SPRINT_ID/complete \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"carryOverIssueIds\": [\"$INCOMPLETE_ISSUE_ID\"],
    \"targetSprintId\": \"$SPRINT2_ID\"
  }"
# Response: { velocity, doneCount, incompleteIssues, carriedOver, movedToBacklog }
```

---

### Step 8: Collaboration

```bash
# Add a comment with @mention
curl -X POST http://localhost:3000/api/issues/$STORY_ID/comments \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"body\":\"Looking good! @[Alice](${ALICE_USER_ID}) please review.\"}"

# Reply to a comment (threaded)
curl -X POST http://localhost:3000/api/issues/$STORY_ID/comments \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"body\":\"On it!\",\"parentId\":\"$COMMENT_ID\"}"

# Watch an issue
curl -X POST http://localhost:3000/api/issues/$STORY_ID/watch \
  -H "Authorization: Bearer $TOKEN"

# Check notifications
curl http://localhost:3000/api/users/$USER_ID/notifications \
  -H "Authorization: Bearer $TOKEN"

# Mark notification read
curl -X PATCH http://localhost:3000/api/users/$USER_ID/notifications/$NOTIF_ID \
  -H "Authorization: Bearer $TOKEN"
```

---

### Step 9: Search & Filters

```bash
# Full-text search
curl "http://localhost:3000/api/search?q=authentication&projectId=$PROJECT_ID" \
  -H "Authorization: Bearer $TOKEN"

# Filter by status + type
curl "http://localhost:3000/api/search?status=In%20Progress&type=STORY&projectId=$PROJECT_ID" \
  -H "Authorization: Bearer $TOKEN"

# Filter by label + priority
curl "http://localhost:3000/api/search?label=auth&priority=HIGH&projectId=$PROJECT_ID" \
  -H "Authorization: Bearer $TOKEN"

# Paginate with cursor
curl "http://localhost:3000/api/search?projectId=$PROJECT_ID&limit=5" \
  -H "Authorization: Bearer $TOKEN"
# Response includes nextCursor — pass as ?cursor= for next page
```

---

### Step 10: Real-time (WebSocket)

```javascript
import { io } from 'socket.io-client';

const socket = io('http://localhost:3000', {
  auth: { token: 'your-jwt-token' }
});

socket.on('connect', () => {
  // Join project room
  socket.emit('join_project', { projectId: 'your-project-id' });
});

// Listen for board events
socket.on('issue_created',  (issue)  => console.log('New issue:', issue.issueKey));
socket.on('issue_updated',  (issue)  => console.log('Updated:', issue.issueKey));
socket.on('issue_moved',    (data)   => console.log('Moved:', data));
socket.on('comment_added',  (data)   => console.log('Comment on:', data.issueId));
socket.on('sprint_updated', (sprint) => console.log('Sprint:', sprint));

// Presence
socket.on('presence_update', ({ users }) => {
  console.log('Active users:', users.map(u => u.displayName));
});

// Reconnect — replay missed events
socket.on('reconnect', () => {
  socket.emit('replay_events', {
    projectId: 'your-project-id',
    since: lastKnownEventTime
  });
});
socket.on('replay_events_response', ({ events }) => {
  events.forEach(applyEvent);
});
```

---

## 10. API Reference

Full interactive docs at: `http://localhost:3000/api-docs`

### Quick Reference

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/auth/register` | No | Register new user |
| POST | `/api/auth/login` | No | Login → JWT |
| GET | `/api/auth/me` | Yes | Current user |
| POST | `/api/projects` | Yes | Create project + default workflow |
| GET | `/api/projects/:id` | Yes | Project details |
| GET | `/api/projects/:id/board` | Yes | Kanban board (grouped by status) |
| GET | `/api/projects/:id/workflow` | Yes | Statuses + transitions |
| POST | `/api/projects/:id/workflow/statuses` | Yes | Add custom status |
| POST | `/api/projects/:id/workflow/transitions` | Yes | Add transition rule |
| GET | `/api/projects/:id/activity` | Yes | Paginated activity feed |
| GET | `/api/projects/:id/presence` | Yes | Active WebSocket users |
| POST | `/api/projects/:id/issues` | Yes | Create issue |
| GET | `/api/projects/:id/issues` | Yes | List issues (filterable) |
| GET | `/api/issues/:id` | Yes | Issue detail with hierarchy |
| PATCH | `/api/issues/:id` | Yes | Update fields (requires version) |
| DELETE | `/api/issues/:id` | Yes | Delete issue |
| POST | `/api/issues/:id/transitions` | Yes | Change status (workflow validated) |
| POST | `/api/issues/:id/watch` | Yes | Watch issue |
| DELETE | `/api/issues/:id/watch` | Yes | Unwatch |
| GET | `/api/projects/:id/sprints` | Yes | List sprints |
| POST | `/api/projects/:id/sprints` | Yes | Create sprint |
| GET | `/api/sprints/:id` | Yes | Sprint + issues |
| PATCH | `/api/sprints/:id` | Yes | Update sprint |
| POST | `/api/sprints/:id/start` | Yes | Activate sprint |
| POST | `/api/sprints/:id/complete` | Yes | Complete sprint + carry-over |
| POST | `/api/sprints/:id/issues` | Yes | Move issue into sprint |
| GET | `/api/issues/:id/comments` | Yes | Threaded comments |
| POST | `/api/issues/:id/comments` | Yes | Add comment (@mention support) |
| PATCH | `/api/comments/:id` | Yes | Edit own comment |
| DELETE | `/api/comments/:id` | Yes | Delete own comment |
| GET | `/api/users/:id/notifications` | Yes | Notification inbox |
| PATCH | `/api/users/:id/notifications/:nid` | Yes | Mark read |
| GET | `/api/search` | Yes | Full-text + filtered search |

---

## 11. Running Tests

```bash
# Make sure server is running first:
NODE_TLS_REJECT_UNAUTHORIZED=0 npm run dev

# In another terminal:
bash test/run-tests.sh
```

The test suite covers:
- Auth: register, login, duplicates, wrong password, missing fields, unauthenticated
- Projects: CRUD, default workflow creation, duplicate key, invalid key
- Issues: all 5 types, hierarchy (Epic→Story→Subtask), filters, missing title, wrong project
- Workflow: all 3 assignment scenarios (invalid, blocked path, full valid flow, custom status)
- Optimistic locking: stale version → 409, retry → 200, missing version → 400
- Sprints: full lifecycle, carry-over, velocity, one-active enforcement, cursor pagination
- Comments: threading, @mention, edit/delete own, 403 on others, empty body
- Notifications: fan-out, mark read, 403 cross-user access
- Activity feed: cursor pagination, multiple pages
- Search: full-text, all filter types, cursor pagination, label array filter
- Board: sprint filter, column grouping
- Edge cases: 404 on deleted/non-existent resources
