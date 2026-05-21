#!/usr/bin/env bash
# ============================================================
#  Aggressive end-to-end test suite
#  Usage:  cd project-management-platform && bash test/run-tests.sh
# ============================================================
set -o pipefail
BASE="http://localhost:3000/api"
PASS=0; FAIL=0

GREEN='\033[0;32m'; RED='\033[0;31m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'

section() { echo -e "\n${CYAN}${BOLD}━━━  $1  ━━━${NC}"; }
pass()    { PASS=$((PASS+1)); echo -e "  ${GREEN}✓${NC} $1"; }
fail()    { FAIL=$((FAIL+1)); echo -e "  ${RED}✗${NC} $1"; }
info()    { echo -e "  ${YELLOW}→${NC} $1"; }

# ── core assertion helpers ───────────────────────────────────
assert_http() {
  local label=$1 expected=$2 actual=$3
  [[ "$actual" == "$expected" ]] \
    && pass "$label (HTTP $actual)" \
    || fail "$label — expected HTTP $expected, got HTTP $actual"
}
assert_eq() {
  [[ "$3" == "$2" ]] && pass "$1" || fail "$1 — expected '$2', got '$3'"
}
assert_gte() {
  [[ "$3" -ge "$2" ]] 2>/dev/null && pass "$1 (got $3)" || fail "$1 — expected ≥$2, got $3"
}
assert_contains() {
  echo "$3" | grep -q "$2" && pass "$1" || fail "$1 — '$2' not found in: ${3:0:120}"
}
assert_not_empty() {
  [[ -n "$2" && "$2" != "null" && "$2" != "None" ]] \
    && pass "$1" \
    || fail "$1 — got empty/null"
}

# ── HTTP helpers ─────────────────────────────────────────────
# Returns body\nHTTP:NNN
req() { curl -s -w "\nHTTP:%{http_code}" "$@"; }
code() { printf '%s' "$1" | grep -oE 'HTTP:[0-9]+' | tail -1 | cut -d: -f2; }
body() {
  printf '%s' "$1" | python3 -c "
import sys
raw=sys.stdin.read()
lines=raw.split('\n')
print('\n'.join(l for l in lines if not l.startswith('HTTP:')).rstrip())
" 2>/dev/null
}
export -f body
# Extract JSON field; outputs JSON for dicts/lists, plain string for scalars
jq_() {
  local raw="$1" path="$2"
  printf '%s' "$raw" | python3 -c "
import sys,json
raw=sys.stdin.read()
lines=raw.split('\n')
b='\n'.join(l for l in lines if not l.startswith('HTTP:')).rstrip()
try:
    v=json.loads(b)$path
    if isinstance(v,(dict,list)): print(json.dumps(v))
    elif v is None: print('null')
    else: print(v)
except: print('')
" 2>/dev/null
}

AUTH="-H 'Content-Type: application/json'"

# ============================================================
echo -e "${BOLD}Project Management Platform — Aggressive Test Suite${NC}"
echo "Target: $BASE"
echo "Started: $(date)"

# ============================================================
section "0. Server Health"
# ============================================================
R=$(req "$BASE/../health")
assert_http "Health check" "200" "$(code "$R")"
assert_contains "Health ok" '"ok"' "$(body "$R")"

# ============================================================
section "1. Auth — Register, Login, Edge Cases"
# ============================================================
S=$RANDOM
EMAIL_A="tester_a_${S}@pm.test"
EMAIL_B="tester_b_${S}@pm.test"

R=$(req -X POST $BASE/auth/register \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$EMAIL_A\",\"displayName\":\"Alice $S\",\"password\":\"password123\"}")
assert_http "Register User A" "201" "$(code "$R")"
TOKEN_A=$(jq_ "$R" "['token']")
USER_A_ID=$(jq_ "$R" "['user']['id']")
assert_not_empty "Token A" "$TOKEN_A"
assert_not_empty "User A ID" "$USER_A_ID"

R=$(req -X POST $BASE/auth/register \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$EMAIL_B\",\"displayName\":\"Bob $S\",\"password\":\"password123\"}")
assert_http "Register User B" "201" "$(code "$R")"
TOKEN_B=$(jq_ "$R" "['token']")
USER_B_ID=$(jq_ "$R" "['user']['id']")
assert_not_empty "Token B" "$TOKEN_B"
assert_not_empty "User B ID" "$USER_B_ID"
info "User A: $USER_A_ID | User B: $USER_B_ID"

# Duplicate email → 409
R=$(req -X POST $BASE/auth/register \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$EMAIL_A\",\"displayName\":\"Dup\",\"password\":\"password123\"}")
assert_http "Duplicate email → 409" "409" "$(code "$R")"

# Wrong password → 401
R=$(req -X POST $BASE/auth/login \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$EMAIL_A\",\"password\":\"wrongpass\"}")
assert_http "Wrong password → 401" "401" "$(code "$R")"

# Missing field → 400
R=$(req -X POST $BASE/auth/register \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"bad\"}")
assert_http "Missing fields → 400" "400" "$(code "$R")"

# No token → 401
R=$(req $BASE/auth/me)
assert_http "No token → 401" "401" "$(code "$R")"

# GET /me
R=$(req $BASE/auth/me -H "Authorization: Bearer $TOKEN_A")
assert_http "GET /me → 200" "200" "$(code "$R")"
assert_contains "GET /me has email" "$EMAIL_A" "$(body "$R")"

# Refresh token via login
R=$(req -X POST $BASE/auth/login \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$EMAIL_A\",\"password\":\"password123\"}")
assert_http "Login → 200" "200" "$(code "$R")"
TOKEN_A=$(jq_ "$R" "['token']")

# ============================================================
section "2. Projects — CRUD, Workflow Creation, Validation"
# ============================================================
PKEY=$(python3 -c "import random,string;print('T'+''.join(random.choices(string.ascii_uppercase,k=4)))")

R=$(req -X POST $BASE/projects \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"key\":\"$PKEY\",\"name\":\"Aggressive Test $S\",\"description\":\"Full suite\"}")
assert_http "Create project → 201" "201" "$(code "$R")"
PROJ_ID=$(jq_ "$R" "['id']")
assert_not_empty "Project ID" "$PROJ_ID"
info "Project: $PKEY ($PROJ_ID)"

# Default workflow
R=$(req $BASE/projects/$PROJ_ID/workflow -H "Authorization: Bearer $TOKEN_A")
assert_http "GET workflow → 200" "200" "$(code "$R")"
WFLOW_BODY=$(body "$R")
SC=$(printf '%s' "$WFLOW_BODY" | python3 -c "import sys,json;print(len(json.loads(sys.stdin.read())['statuses']))" 2>/dev/null)
assert_eq "4 default statuses" "4" "$SC"

S_TODO=$(  printf '%s' "$WFLOW_BODY" | python3 -c "import sys,json;r=json.loads(sys.stdin.read())['statuses'];print(next(s['id'] for s in r if s['name']=='To Do'))" 2>/dev/null)
S_INPROG=$(printf '%s' "$WFLOW_BODY" | python3 -c "import sys,json;r=json.loads(sys.stdin.read())['statuses'];print(next(s['id'] for s in r if s['name']=='In Progress'))" 2>/dev/null)
S_REVIEW=$(printf '%s' "$WFLOW_BODY" | python3 -c "import sys,json;r=json.loads(sys.stdin.read())['statuses'];print(next(s['id'] for s in r if s['name']=='In Review'))" 2>/dev/null)
S_DONE=$(  printf '%s' "$WFLOW_BODY" | python3 -c "import sys,json;r=json.loads(sys.stdin.read())['statuses'];print(next(s['id'] for s in r if s['name']=='Done'))" 2>/dev/null)
assert_not_empty "Status: To Do"       "$S_TODO"
assert_not_empty "Status: In Progress" "$S_INPROG"
assert_not_empty "Status: In Review"   "$S_REVIEW"
assert_not_empty "Status: Done"        "$S_DONE"
info "S_TODO=$S_TODO | S_INPROG=$S_INPROG | S_REVIEW=$S_REVIEW | S_DONE=$S_DONE"

# GET project detail
R=$(req $BASE/projects/$PROJ_ID -H "Authorization: Bearer $TOKEN_A")
assert_http "GET project → 200" "200" "$(code "$R")"
assert_contains "Project key present" "$PKEY" "$(body "$R")"

# Board (empty)
R=$(req $BASE/projects/$PROJ_ID/board -H "Authorization: Bearer $TOKEN_A")
assert_http "GET board → 200" "200" "$(code "$R")"
assert_contains "Board has columns key" "columns" "$(body "$R")"

# Duplicate key → 409
R=$(req -X POST $BASE/projects \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"key\":\"$PKEY\",\"name\":\"Dup\"}")
assert_http "Duplicate project key → 409" "409" "$(code "$R")"

# Numeric key → 400
R=$(req -X POST $BASE/projects \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"key":"1BADD","name":"Bad"}')
assert_http "Key starting with digit → 400" "400" "$(code "$R")"

# Add custom QA status
R=$(req -X POST $BASE/projects/$PROJ_ID/workflow/statuses \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"name":"QA","color":"#8B5CF6","order":5}')
assert_http "Add custom status → 201" "201" "$(code "$R")"
S_QA=$(jq_ "$R" "['id']")
assert_not_empty "QA status ID" "$S_QA"

# Add In Review → QA transition
R=$(req -X POST $BASE/projects/$PROJ_ID/workflow/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"fromStatusId\":\"$S_REVIEW\",\"toStatusId\":\"$S_QA\"}")
assert_http "Add custom transition → 201" "201" "$(code "$R")"

# Verify 5 statuses now
R=$(req $BASE/projects/$PROJ_ID/workflow -H "Authorization: Bearer $TOKEN_A")
SC=$(body "$R" | python3 -c "import sys,json;print(len(json.loads(sys.stdin.read())['statuses']))" 2>/dev/null)
assert_eq "5 statuses after adding QA" "5" "$SC"

# ============================================================
section "3. Issues — All Types, Hierarchy, Validation"
# ============================================================

# EPIC
R=$(req -X POST $BASE/projects/$PROJ_ID/issues \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"type":"EPIC","title":"User Authentication Epic","priority":"HIGH","storyPoints":21,"labels":["auth","backend"]}')
assert_http "Create EPIC → 201" "201" "$(code "$R")"
EPIC_ID=$(jq_ "$R" "['id']")
EPIC_KEY=$(jq_ "$R" "['issueKey']")
assert_not_empty "EPIC ID" "$EPIC_ID"
assert_eq "EPIC key = ${PKEY}-1" "${PKEY}-1" "$EPIC_KEY"

# STORY under EPIC, assigned to B
R=$(req -X POST $BASE/projects/$PROJ_ID/issues \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"type\":\"STORY\",\"title\":\"Login with email\",\"priority\":\"HIGH\",\"storyPoints\":5,\"parentId\":\"$EPIC_ID\",\"assigneeId\":\"$USER_B_ID\"}")
assert_http "Create STORY → 201" "201" "$(code "$R")"
STORY_ID=$(jq_ "$R" "['id']")
STORY_KEY=$(jq_ "$R" "['issueKey']")
assert_eq "STORY key = ${PKEY}-2" "${PKEY}-2" "$STORY_KEY"

# BUG
R=$(req -X POST $BASE/projects/$PROJ_ID/issues \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"type":"BUG","title":"Token not expiring","priority":"HIGHEST","storyPoints":2,"labels":["auth","bug"]}')
assert_http "Create BUG → 201" "201" "$(code "$R")"
BUG_ID=$(jq_ "$R" "['id']")

# SUBTASK under STORY
R=$(req -X POST $BASE/projects/$PROJ_ID/issues \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"type\":\"SUBTASK\",\"title\":\"Write login validation\",\"priority\":\"MEDIUM\",\"storyPoints\":1,\"parentId\":\"$STORY_ID\"}")
assert_http "Create SUBTASK → 201" "201" "$(code "$R")"
SUBTASK_ID=$(jq_ "$R" "['id']")

# TASK
R=$(req -X POST $BASE/projects/$PROJ_ID/issues \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"type":"TASK","title":"Set up CI pipeline","priority":"LOW","storyPoints":3}')
assert_http "Create TASK → 201" "201" "$(code "$R")"
TASK_ID=$(jq_ "$R" "['id']")
info "EPIC=$EPIC_ID | STORY=$STORY_ID | BUG=$BUG_ID | SUBTASK=$SUBTASK_ID | TASK=$TASK_ID"

# GET issue with hierarchy
R=$(req $BASE/issues/$EPIC_ID -H "Authorization: Bearer $TOKEN_A")
assert_http "GET EPIC detail → 200" "200" "$(code "$R")"
CC=$(jq_ "$R" "['children']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "EPIC has 1 child" "1" "$CC"

# STORY should have 1 child (SUBTASK)
R=$(req $BASE/issues/$STORY_ID -H "Authorization: Bearer $TOKEN_A")
CC=$(jq_ "$R" "['children']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "STORY has 1 child (SUBTASK)" "1" "$CC"

# List filtered by type=BUG
R=$(req "$BASE/projects/$PROJ_ID/issues?type=BUG" -H "Authorization: Bearer $TOKEN_A")
assert_http "List type=BUG → 200" "200" "$(code "$R")"
BC=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "1 BUG in project" "1" "$BC"

# List filtered by priority=HIGH
R=$(req "$BASE/projects/$PROJ_ID/issues?priority=HIGH" -H "Authorization: Bearer $TOKEN_A")
HC=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
[[ "$HC" -ge 1 ]] && pass "List priority=HIGH returns results ($HC)" || fail "List priority=HIGH returned 0"

# Missing title → 400
R=$(req -X POST $BASE/projects/$PROJ_ID/issues \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"type":"TASK"}')
assert_http "Missing title → 400" "400" "$(code "$R")"

# Non-existent project → 404
R=$(req -X POST $BASE/projects/00000000-0000-0000-0000-000000000000/issues \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"title":"Ghost"}')
assert_http "Non-existent project → 404" "404" "$(code "$R")"

# ============================================================
section "4. Workflow Engine — Full Transition Matrix"
# ============================================================

# To Do → Done  (skip 2 steps) → 422
R=$(req -X POST $BASE/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_DONE\"}")
assert_http "To Do→Done blocked → 422" "422" "$(code "$R")"
assert_contains "422 error message" "Transition not allowed" "$(body "$R")"
ALLOWED_LIST=$(jq_ "$R" "['details']['allowedTransitions']" | python3 -c "import sys,json;print([t['statusName'] for t in json.load(sys.stdin)])" 2>/dev/null)
assert_contains "Allowed list shows In Progress" "In Progress" "$ALLOWED_LIST"

# To Do → In Review (skip 1 step) → 422
R=$(req -X POST $BASE/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_REVIEW\"}")
assert_http "To Do→In Review blocked → 422" "422" "$(code "$R")"

# Missing statusId → 400
R=$(req -X POST $BASE/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{}')
assert_http "Missing statusId → 400" "400" "$(code "$R")"

# Valid: To Do → In Progress
R=$(req -X POST $BASE/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_INPROG\"}")
assert_http "To Do→In Progress → 200" "200" "$(code "$R")"
assert_contains "Status is In Progress" "In Progress" "$(body "$R")"

# In Progress → Done → 422 (must go through In Review first)
R=$(req -X POST $BASE/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_DONE\"}")
assert_http "In Progress→Done blocked → 422" "422" "$(code "$R")"

# In Progress → In Review
R=$(req -X POST $BASE/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_REVIEW\"}")
assert_http "In Progress→In Review → 200" "200" "$(code "$R")"

# In Review → In Progress (revert)
R=$(req -X POST $BASE/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_INPROG\"}")
assert_http "In Review→In Progress (revert) → 200" "200" "$(code "$R")"

# Back to In Review then Done
req -X POST $BASE/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_REVIEW\"}" > /dev/null
R=$(req -X POST $BASE/issues/$STORY_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_DONE\"}")
assert_http "In Review→Done → 200" "200" "$(code "$R")"

# BUG → In Progress → In Review → custom QA
req -X POST $BASE/issues/$BUG_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_INPROG\"}" > /dev/null
req -X POST $BASE/issues/$BUG_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_REVIEW\"}" > /dev/null
R=$(req -X POST $BASE/issues/$BUG_ID/transitions \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"statusId\":\"$S_QA\"}")
assert_http "In Review→custom QA → 200" "200" "$(code "$R")"

# ============================================================
section "5. Optimistic Locking — Concurrent Updates"
# ============================================================
R=$(req $BASE/issues/$TASK_ID -H "Authorization: Bearer $TOKEN_A")
VER=$(jq_ "$R" "['version']")
info "Current version: $VER"
NEXT_VER=$((VER + 1))

# User A correct version
R=$(req -X PATCH $BASE/issues/$TASK_ID \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"title\":\"Updated by A\",\"version\":$VER}")
assert_http "User A PATCH correct version → 200" "200" "$(code "$R")"
V2=$(jq_ "$R" "['version']")
assert_eq "Version incremented to $NEXT_VER" "$NEXT_VER" "$V2"

# User B stale version (still has VER, but DB is now NEXT_VER)
R=$(req -X PATCH $BASE/issues/$TASK_ID \
  -H "Authorization: Bearer $TOKEN_B" \
  -H "Content-Type: application/json" \
  -d "{\"priority\":\"HIGHEST\",\"version\":$VER}")
assert_http "User B stale version → 409" "409" "$(code "$R")"
assert_contains "409 message = Conflict" "Conflict" "$(body "$R")"

# User B refreshed version
R=$(req -X PATCH $BASE/issues/$TASK_ID \
  -H "Authorization: Bearer $TOKEN_B" \
  -H "Content-Type: application/json" \
  -d "{\"priority\":\"HIGHEST\",\"version\":$NEXT_VER}")
assert_http "User B refreshed version → 200" "200" "$(code "$R")"
assert_contains "Priority updated" "HIGHEST" "$(body "$R")"

# No version field → 400
R=$(req -X PATCH $BASE/issues/$TASK_ID \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"title":"No version"}')
assert_http "PATCH without version → 400" "400" "$(code "$R")"

# Rapid sequential updates (version chain)
V=$(jq_ "$(req $BASE/issues/$TASK_ID -H "Authorization: Bearer $TOKEN_A")" "['version']")
for i in 1 2 3; do
  R=$(req -X PATCH $BASE/issues/$TASK_ID \
    -H "Authorization: Bearer $TOKEN_A" \
    -H "Content-Type: application/json" \
    -d "{\"storyPoints\":$i,\"version\":$V}")
  assert_http "Chain update $i → 200" "200" "$(code "$R")"
  V=$(jq_ "$R" "['version']")
done

# ============================================================
section "6. Sprint Lifecycle — Full Scenario 2"
# ============================================================

# Create sprint 1
R=$(req -X POST $BASE/projects/$PROJ_ID/sprints \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"name":"Sprint 1","goal":"Ship auth","startDate":"2024-01-15T00:00:00Z","endDate":"2024-01-29T00:00:00Z"}')
assert_http "Create Sprint 1 → 201" "201" "$(code "$R")"
SP1_ID=$(jq_ "$R" "['id']")
assert_not_empty "Sprint 1 ID" "$SP1_ID"

# Create sprint 2
R=$(req -X POST $BASE/projects/$PROJ_ID/sprints \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"name":"Sprint 2","goal":"Carry-over sprint"}')
assert_http "Create Sprint 2 → 201" "201" "$(code "$R")"
SP2_ID=$(jq_ "$R" "['id']")

# Update sprint name
R=$(req -X PATCH $BASE/sprints/$SP1_ID \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"name":"Sprint 1 — Auth","goal":"Ship user authentication"}')
assert_http "PATCH sprint → 200" "200" "$(code "$R")"
assert_contains "Sprint name updated" "Sprint 1" "$(body "$R")"

# Move issues to sprint 1
for IID in "$TASK_ID" "$BUG_ID" "$SUBTASK_ID"; do
  R=$(req -X POST $BASE/sprints/$SP1_ID/issues \
    -H "Authorization: Bearer $TOKEN_A" \
    -H "Content-Type: application/json" \
    -d "{\"issueId\":\"$IID\"}")
  assert_http "Move issue to sprint → 200" "200" "$(code "$R")"
done

# GET sprint detail
R=$(req $BASE/sprints/$SP1_ID -H "Authorization: Bearer $TOKEN_A")
assert_http "GET sprint → 200" "200" "$(code "$R")"
IC=$(jq_ "$R" "['issues']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "Sprint has 3 issues" "3" "$IC"

# Start sprint
R=$(req -X POST $BASE/sprints/$SP1_ID/start -H "Authorization: Bearer $TOKEN_A")
assert_http "Start sprint → 200" "200" "$(code "$R")"
assert_contains "Status ACTIVE" "ACTIVE" "$(body "$R")"

# Cannot start 2nd sprint while 1 is active
R=$(req -X POST $BASE/sprints/$SP2_ID/start -H "Authorization: Bearer $TOKEN_A")
assert_http "Start 2nd sprint blocked → 400" "400" "$(code "$R")"

# Cannot complete a PLANNING sprint
R=$(req -X POST $BASE/sprints/$SP2_ID/complete -H "Authorization: Bearer $TOKEN_A")
assert_http "Complete PLANNING sprint → 400" "400" "$(code "$R")"

# Complete sprint with carry-over (STORY is Done, others incomplete)
R=$(req -X POST $BASE/sprints/$SP1_ID/complete \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d "{\"carryOverIssueIds\":[\"$TASK_ID\"],\"targetSprintId\":\"$SP2_ID\"}")
assert_http "Complete sprint → 200" "200" "$(code "$R")"
assert_contains "Has velocity field" "velocity" "$(body "$R")"
assert_contains "Has incompleteIssues" "incompleteIssues" "$(body "$R")"
CARRIED=$(jq_ "$R" "['carriedOver']")
assert_eq "1 issue carried to Sprint 2" "1" "$CARRIED"

# Task should now be in Sprint 2
R=$(req $BASE/issues/$TASK_ID -H "Authorization: Bearer $TOKEN_A")
TASK_SP=$(jq_ "$R" "['sprintId']")
assert_eq "Task sprintId = SP2" "$SP2_ID" "$TASK_SP"

# Cannot complete already completed sprint
R=$(req -X POST $BASE/sprints/$SP1_ID/complete -H "Authorization: Bearer $TOKEN_A")
assert_http "Re-complete sprint → 400" "400" "$(code "$R")"

# List sprints
R=$(req $BASE/projects/$PROJ_ID/sprints -H "Authorization: Bearer $TOKEN_A")
assert_http "List sprints → 200" "200" "$(code "$R")"
SPC=$(body "$R" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "2 sprints" "2" "$SPC"

# ============================================================
section "7. Comments — Threading, Mentions, Edit/Delete, Auth"
# ============================================================

# Root comment
R=$(req -X POST $BASE/issues/$EPIC_ID/comments \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"body":"Root comment. Great epic scope."}')
assert_http "Add root comment → 201" "201" "$(code "$R")"
C1_ID=$(jq_ "$R" "['id']")
assert_not_empty "Comment 1 ID" "$C1_ID"

# Reply to root (threaded) with @mention
R=$(req -X POST $BASE/issues/$EPIC_ID/comments \
  -H "Authorization: Bearer $TOKEN_B" \
  -H "Content-Type: application/json" \
  -d "{\"body\":\"@[Alice](${USER_A_ID}) agreed!\",\"parentId\":\"$C1_ID\"}")
assert_http "Add threaded reply → 201" "201" "$(code "$R")"
C2_ID=$(jq_ "$R" "['id']")

# Another root comment
R=$(req -X POST $BASE/issues/$EPIC_ID/comments \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"body":"Second root comment"}')
assert_http "Add second root comment → 201" "201" "$(code "$R")"
C3_ID=$(jq_ "$R" "['id']")

# List (only root-level returned, reply nested inside)
R=$(req $BASE/issues/$EPIC_ID/comments -H "Authorization: Bearer $TOKEN_A")
assert_http "List comments → 200" "200" "$(code "$R")"
RC=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "2 root comments" "2" "$RC"
REPLY_C=$(jq_ "$R" "['items']" | python3 -c "import sys,json;r=json.load(sys.stdin);print(len(r[0]['replies']))" 2>/dev/null)
assert_eq "First comment has 1 reply" "1" "$REPLY_C"

# Edit own comment
R=$(req -X PATCH $BASE/comments/$C3_ID \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"body":"Edited second comment"}')
assert_http "Edit own comment → 200" "200" "$(code "$R")"
assert_contains "Edit reflected" "Edited" "$(body "$R")"

# Cannot edit another's comment
R=$(req -X PATCH $BASE/comments/$C2_ID \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"body":"Hijack"}')
assert_http "Edit other's comment → 403" "403" "$(code "$R")"

# Delete own comment
R=$(req -X DELETE $BASE/comments/$C3_ID -H "Authorization: Bearer $TOKEN_A")
assert_http "Delete own comment → 204" "204" "$(code "$R")"

# Cannot delete other's comment
R=$(req -X DELETE $BASE/comments/$C2_ID -H "Authorization: Bearer $TOKEN_A")
assert_http "Delete other's comment → 403" "403" "$(code "$R")"

# Empty body → 400
R=$(req -X POST $BASE/issues/$EPIC_ID/comments \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"body":""}')
assert_http "Empty comment → 400" "400" "$(code "$R")"

# Paginate comments (limit=1)
R=$(req "$BASE/issues/$EPIC_ID/comments?limit=1" -H "Authorization: Bearer $TOKEN_A")
assert_http "Comments pagination → 200" "200" "$(code "$R")"
P1=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "Page 1 has 1 comment" "1" "$P1"

# ============================================================
section "8. Watchers & Notifications"
# ============================================================

# B watches STORY
R=$(req -X POST $BASE/issues/$STORY_ID/watch -H "Authorization: Bearer $TOKEN_B")
assert_http "B watches STORY → 200" "200" "$(code "$R")"
assert_contains "watching=true" "true" "$(body "$R")"

# Watch again idempotent
R=$(req -X POST $BASE/issues/$STORY_ID/watch -H "Authorization: Bearer $TOKEN_B")
assert_http "Watch idempotent → 200" "200" "$(code "$R")"

# A watches STORY too
req -X POST $BASE/issues/$STORY_ID/watch -H "Authorization: Bearer $TOKEN_A" > /dev/null

# A makes a change → B gets notified (already watching)
req -X POST $BASE/issues/$STORY_ID/comments \
  -H "Authorization: Bearer $TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{"body":"Notification trigger comment"}' > /dev/null

# Check B's notifications
R=$(req $BASE/users/$USER_B_ID/notifications -H "Authorization: Bearer $TOKEN_B")
assert_http "Get B's notifications → 200" "200" "$(code "$R")"
NC=$(body "$R" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
info "User B notifications: $NC"
[[ "$NC" -ge 1 ]] && pass "B has ≥1 notification (watcher + assignment)" || fail "B has no notifications (got $NC)"

# Check A's notifications (B's @mention reply)
R=$(req $BASE/users/$USER_A_ID/notifications -H "Authorization: Bearer $TOKEN_A")
assert_http "Get A's notifications → 200" "200" "$(code "$R")"
NA=$(body "$R" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
info "User A notifications: $NA"
[[ "$NA" -ge 1 ]] && pass "A has ≥1 notification (mention)" || fail "A has no notifications (got $NA)"

# Mark first notification read
NOTIF_ID=$(req $BASE/users/$USER_A_ID/notifications \
  -H "Authorization: Bearer $TOKEN_A" | body | python3 -c "import sys,json;r=json.load(sys.stdin);print(r[0]['id'] if r else '')" 2>/dev/null)
if [[ -n "$NOTIF_ID" && "$NOTIF_ID" != "" ]]; then
  R=$(req -X PATCH "$BASE/users/$USER_A_ID/notifications/$NOTIF_ID" -H "Authorization: Bearer $TOKEN_A")
  assert_http "Mark notification read → 200" "200" "$(code "$R")"
  assert_contains "read=true" '"read": true' "$(body "$R")"
fi

# Cross-user notification access → 403
R=$(req $BASE/users/$USER_A_ID/notifications -H "Authorization: Bearer $TOKEN_B")
assert_http "Cross-user notifications → 403" "403" "$(code "$R")"

# Unwatch
R=$(req -X DELETE $BASE/issues/$STORY_ID/watch -H "Authorization: Bearer $TOKEN_B")
assert_http "Unwatch → 200" "200" "$(code "$R")"
assert_contains "watching=false" "false" "$(body "$R")"

# ============================================================
section "9. Activity Feed — Cursor Pagination"
# ============================================================
R=$(req "$BASE/projects/$PROJ_ID/activity?limit=5" -H "Authorization: Bearer $TOKEN_A")
assert_http "Activity feed → 200" "200" "$(code "$R")"
AC=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
[[ "$AC" -ge 1 ]] && pass "Activity feed has $AC items" || fail "Activity feed empty"
assert_contains "hasMore field present" "hasMore" "$(body "$R")"

HM=$(jq_ "$R" "['hasMore']")
NC_VAL=$(jq_ "$R" "['nextCursor']")
info "hasMore=$HM  nextCursor=$(echo $NC_VAL | head -c 20)..."

# Page 2 via cursor
if [[ "$HM" == "True" && -n "$NC_VAL" && "$NC_VAL" != "None" ]]; then
  R2=$(req "$BASE/projects/$PROJ_ID/activity?limit=5&cursor=$NC_VAL" -H "Authorization: Bearer $TOKEN_A")
  assert_http "Activity page 2 → 200" "200" "$(code "$R2")"
  AC2=$(jq_ "$R2" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
  [[ "$AC2" -ge 1 ]] && pass "Page 2 has $AC2 items" || fail "Page 2 empty"
fi

# Action types should include known events
ACTIVITY_FULL=$(req "$BASE/projects/$PROJ_ID/activity?limit=50" -H "Authorization: Bearer $TOKEN_A")
ACTIONS=$(body "$ACTIVITY_FULL" | python3 -c "import sys,json;r=json.loads(sys.stdin.read());print(' '.join(sorted(set(i['action'] for i in r['items']))))" 2>/dev/null)
info "Action types seen: $ACTIONS"
assert_contains "issue_created logged" "issue_created" "$ACTIONS"
assert_contains "status_changed logged" "status_changed" "$ACTIONS"
assert_contains "comment_added logged"  "comment_added" "$ACTIONS"

# ============================================================
section "10. Search — Full-text, Filters, Pagination"
# ============================================================
sleep 1   # settle

# Full-text: title match
R=$(req "$BASE/search?q=authentication&projectId=$PROJ_ID" -H "Authorization: Bearer $TOKEN_A")
assert_http "Search q=authentication → 200" "200" "$(code "$R")"
FT=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
[[ "$FT" -ge 1 ]] && pass "Full-text 'authentication' returns $FT results" || fail "0 results for 'authentication'"

# Full-text: another keyword (token in title)
R=$(req "$BASE/search?q=expir&projectId=$PROJ_ID" -H "Authorization: Bearer $TOKEN_A")
assert_http "Search q=expir → 200" "200" "$(code "$R")"
PT=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
[[ "$PT" -ge 1 ]] && pass "Full-text 'expir' (BUG title) returns $PT results" || fail "0 results for 'expir'"

# Filter type=BUG
R=$(req "$BASE/search?type=BUG&projectId=$PROJ_ID" -H "Authorization: Bearer $TOKEN_A")
BF=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "Filter type=BUG returns 1" "1" "$BF"

# Filter type=EPIC
R=$(req "$BASE/search?type=EPIC&projectId=$PROJ_ID" -H "Authorization: Bearer $TOKEN_A")
EF=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "Filter type=EPIC returns 1" "1" "$EF"

# Filter priority=HIGHEST
R=$(req "$BASE/search?priority=HIGHEST&projectId=$PROJ_ID" -H "Authorization: Bearer $TOKEN_A")
assert_http "Filter priority=HIGHEST → 200" "200" "$(code "$R")"
PHC=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
[[ "$PHC" -ge 1 ]] && pass "HIGHEST priority returns $PHC result(s)" || fail "0 HIGHEST priority results"

# Filter label=auth
R=$(req "$BASE/search?label=auth&projectId=$PROJ_ID" -H "Authorization: Bearer $TOKEN_A")
LF=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
[[ "$LF" -ge 2 ]] && pass "Label=auth returns $LF results" || fail "Expected ≥2 for label=auth, got $LF"

# Filter label=bug
R=$(req "$BASE/search?label=bug&projectId=$PROJ_ID" -H "Authorization: Bearer $TOKEN_A")
LB=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "Label=bug returns 1" "1" "$LB"

# Filter status
R=$(req "$BASE/search?status=Done&projectId=$PROJ_ID" -H "Authorization: Bearer $TOKEN_A")
SF=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
[[ "$SF" -ge 1 ]] && pass "Status=Done returns $SF result(s)" || fail "Status=Done returned 0"

# Unfiltered all issues
R=$(req "$BASE/search?projectId=$PROJ_ID" -H "Authorization: Bearer $TOKEN_A")
ALL=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
[[ "$ALL" -ge 4 ]] && pass "Unfiltered returns $ALL issues (≥4)" || fail "Expected ≥4 issues, got $ALL"

# Cursor pagination
R=$(req "$BASE/search?projectId=$PROJ_ID&limit=2" -H "Authorization: Bearer $TOKEN_A")
P1C=$(jq_ "$R" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "Search page 1 has 2 results" "2" "$P1C"
NCUR=$(jq_ "$R" "['nextCursor']")
assert_not_empty "Page 1 has nextCursor" "$NCUR"

R2=$(req "$BASE/search?projectId=$PROJ_ID&limit=2&cursor=$NCUR" -H "Authorization: Bearer $TOKEN_A")
assert_http "Search page 2 → 200" "200" "$(code "$R2")"
P2C=$(jq_ "$R2" "['items']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
[[ "$P2C" -ge 1 ]] && pass "Search page 2 has $P2C results" || fail "Search page 2 empty"

# ============================================================
section "11. Board View — Column Grouping & Sprint Filter"
# ============================================================
R=$(req $BASE/projects/$PROJ_ID/board -H "Authorization: Bearer $TOKEN_A")
assert_http "Board default → 200" "200" "$(code "$R")"
COL_C=$(jq_ "$R" "['columns']" | python3 -c "import sys,json;print(len(json.load(sys.stdin)))" 2>/dev/null)
assert_eq "Board has 5 columns (includes QA)" "5" "$COL_C"

# Sprint filter
R=$(req "$BASE/projects/$PROJ_ID/board?sprintId=$SP2_ID" -H "Authorization: Bearer $TOKEN_A")
assert_http "Board sprint filter → 200" "200" "$(code "$R")"
SPRINT_TOTAL=$(jq_ "$R" "['columns']" | python3 -c "
import sys,json
r=json.load(sys.stdin)
print(sum(len(col['issues']) for col in r))
" 2>/dev/null)
[[ "$SPRINT_TOTAL" -ge 1 ]] && pass "Sprint board has $SPRINT_TOTAL issues (carried task)" \
  || fail "Sprint board empty (expected carried task)"

# ============================================================
section "12. Presence Endpoint"
# ============================================================
R=$(req $BASE/projects/$PROJ_ID/presence -H "Authorization: Bearer $TOKEN_A")
assert_http "Presence endpoint → 200" "200" "$(code "$R")"
assert_contains "Presence has activeUsers" "activeUsers" "$(body "$R")"

# ============================================================
section "13. Delete & 404 Handling"
# ============================================================
# Delete SUBTASK
R=$(req -X DELETE $BASE/issues/$SUBTASK_ID -H "Authorization: Bearer $TOKEN_A")
assert_http "Delete issue → 204" "204" "$(code "$R")"

# GET deleted issue → 404
R=$(req $BASE/issues/$SUBTASK_ID -H "Authorization: Bearer $TOKEN_A")
assert_http "GET deleted issue → 404" "404" "$(code "$R")"

# GET non-existent project → 404
R=$(req $BASE/projects/00000000-0000-0000-0000-000000000000 -H "Authorization: Bearer $TOKEN_A")
assert_http "Non-existent project → 404" "404" "$(code "$R")"

# GET non-existent sprint → 404
R=$(req $BASE/sprints/00000000-0000-0000-0000-000000000000 -H "Authorization: Bearer $TOKEN_A")
assert_http "Non-existent sprint → 404" "404" "$(code "$R")"

# GET non-existent issue → 404
R=$(req $BASE/issues/00000000-0000-0000-0000-000000000000 -H "Authorization: Bearer $TOKEN_A")
assert_http "Non-existent issue → 404" "404" "$(code "$R")"

# ============================================================
section "14. Swagger UI"
# ============================================================
R=$(req "http://localhost:3000/api-docs/")
assert_http "Swagger UI → 200" "200" "$(code "$R")"
assert_contains "Swagger HTML" "swagger" "$(body "$R")"

# ============================================================
echo ""
TOTAL=$((PASS+FAIL))
echo -e "${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "  ${BOLD}Results: $TOTAL tests run${NC}"
echo -e "  ${GREEN}Passed : $PASS${NC}"
echo -e "  ${RED}Failed : $FAIL${NC}"
echo -e "${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
[[ $FAIL -eq 0 ]] \
  && echo -e "${GREEN}${BOLD}All tests passed!${NC}" \
  || echo -e "${RED}${BOLD}$FAIL test(s) failed.${NC}"
exit $FAIL
