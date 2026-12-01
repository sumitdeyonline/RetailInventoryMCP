# Retail Inventory AI Assistant — Complete Architecture, Module & Deployment Guide

This guide explains how every layer of the **Retail Inventory AI Assistant** works together—from the React chat UI and multi-layer AI guardrails down to the dual-transport MCP server, SQLite/RAG data layer, Docker Compose stack on your InterServer Linux VPS, and automated GitHub Actions CI/CD pipeline.

---

## 1. End-to-End System Architecture

```mermaid
flowchart TB
    Browser["End User Browser<br/>React 19 SPA · /s/&lt;12-digit-id&gt; URLs<br/>localStorage (up to 20 sessions)"]
    ExtMCP["External MCP Clients<br/>MCP Inspector · Cursor · Claude · curl"]

    subgraph VPS["InterServer Linux VPS (Ubuntu/Debian · UFW: 22, 80, 443)"]
        subgraph DockerNet["Private Docker Bridge Network (retail-net)"]
            Caddy["retail-caddy (caddy:2-alpine)<br/>Port 80: 308 HTTPS Redirect + ACME http-01<br/>Port 443: Let's Encrypt shortlived TLS + HSTS"]
            Frontend["retail-frontend (nginx:1.27-alpine · :80)<br/>Static Vite Bundle + SPA /index.html Fallback"]

            subgraph Backend["retail-backend (python:3.12-slim · :8000 · non-root appuser)"]
                API["FastAPI + Uvicorn (1 worker)<br/>/chat · /sessions · /tools · /health"]
                Guard["Guardrails (backend/guardrails.py)<br/>Rate Limit · Deterministic · LLM Classifier · Output Redaction"]
                Memory["LangGraph MemorySaver<br/>(thread_id = 12-digit session_id)"]
                Agent["LangGraph ReAct Agent (gpt-4o-mini)"]
                MCPStdio["MCP Subprocess (stdio)<br/>mcp_server/server.py"]
                MCPHttp["Mounted MCP Streamable HTTP<br/>/mcp (MCPAuthASGIWrapper)"]

                API --> Guard
                Guard --> Agent
                Agent <--> Memory
                Agent <-->|"JSON-RPC over stdin/stdout"| MCPStdio
            end
        end

        subgraph Persistence["Persistent Storage"]
            DataMount[("./data Host Bind Mount<br/>inventory.db (SQLite)<br/>vector_store.json (RAG)")]
            CaddyVol[("Docker Volumes<br/>caddy_data / caddy_config")]
        end
    end

    OpenAI["OpenAI API (Outbound HTTPS)<br/>gpt-4o-mini (Agent & Guardrail)<br/>text-embedding-3-small (RAG)"]

    Browser -->|"HTTPS :443"| Caddy
    ExtMCP -->|"HTTPS :443 /mcp<br/>X-API-Key or Bearer"| Caddy
    Caddy -->|"GET / & /s/&lt;id&gt;"| Frontend
    Caddy -->|"/api/* -> /*<br/>(injects X-API-Key)"| API
    Caddy -->|"/mcp*<br/>(passes client auth)"| MCPHttp
    Caddy --- CaddyVol
    MCPStdio <--> DataMount
    MCPHttp <--> DataMount
    Guard --> OpenAI
    Agent --> OpenAI
    MCPStdio --> OpenAI
    MCPHttp --> OpenAI
```

### Core Design Principles
- **Single Public Edge (`retail-caddy`)**: Only Caddy binds host ports `80` and `443`. Frontend (`:80`) and Backend (`:8000`) are completely unreachable from the public internet.
- **Zero Secrets in Frontend JS**: The React app calls same-origin `/api/*` endpoints; Caddy strips `/api` and injects `X-API-Key` server-side so `APP_API_KEY` never leaks into browser JavaScript.
- **Defense-in-Depth AI Safety**: Every chat turn passes through 4 ordered layers—rate limiting, deterministic pre-LLM rules, an optional context-aware LLM topic classifier, and post-LLM output redaction—plus input validation inside every MCP tool.
- **Dual-Transport MCP**: The same [mcp_server/server.py](mcp_server/server.py) tool definitions serve the internal LangGraph agent over `stdio` pipes **and** external clients over authenticated Streamable HTTP at `/mcp`.

---

## 2. Code Module Breakdown

### 2.1 Frontend Layer (`frontend/`)

| File | Role & Key Details |
|---|---|
| [frontend/src/App.jsx](frontend/src/App.jsx) | Main React 19 chat application. Manages active session state, collapsible **Recent Searches** sidebar (`localStorage` key `retail_inventory_sessions`, max 20 sessions), 12-digit numeric session IDs (`crypto.getRandomValues`), History API URL routing (`/` for New Chat, `/s/<id>` for saved sessions, `popstate` Back/Forward support, native `<a href>` new-tab clicking), remote hydration (`GET /api/sessions/{id}`), session deletion (`DELETE /api/sessions/{id}`), **Guardrail Notice** badges (`ShieldAlert`), HTTP `429` handling, and a `400–500` character counter. |
| [frontend/src/index.css](frontend/src/index.css) | Clean light-theme design system (`--bg-page: #eef2f6`, `--bg-panel: #ffffff`, `--bg-sidebar: #f8fafc`, `--accent: #2563eb`), two-pane `.app-shell` layout, guardrail notice styling, and responsive transitions. |
| [frontend/vite.config.js](frontend/vite.config.js) | Local dev proxy forwarding `/api/*` to `http://localhost:8000/*` so local dev matches production routing. |
| [frontend/nginx.conf](frontend/nginx.conf) | Lightweight Nginx config serving static hashed `/assets/` (1-year immutable cache), internal `/nginx-health`, and `try_files $uri $uri/ /index.html;` so direct loads/refreshes of `/s/<id>` never 404. |
| [frontend/Dockerfile](frontend/Dockerfile) | Multi-stage build: compiles Vite bundle in `node:22-alpine`, copies only `dist/` into `nginx:1.27-alpine` with a built-in `HEALTHCHECK`. |

### 2.2 Backend & Guardrails Layer (`backend/`)

| File | Role & Key Details |
|---|---|
| [backend/main.py](backend/main.py) | FastAPI orchestrator. In `lifespan`, launches `mcp_server/server.py` via `sys.executable` (`stdio_client`), loads MCP tools into `create_react_agent(..., checkpointer=_memory)` (`MemorySaver`), and starts `mcp_server_instance.session_manager.run()`. Exposes `GET /health`, `POST /sessions`, `GET /sessions/{session_id}`, `DELETE /sessions/{session_id}`, `GET /tools`, `POST /chat`, and mounts `MCPAuthASGIWrapper(mcp_server_instance.streamable_http_app())` at `/` (serving `/mcp` directly without `307` redirects). |
| [backend/guardrails.py](backend/guardrails.py) | Four-stage guardrail engine: `SlidingWindowRateLimiter` (30 req/60s default per client IP), `check_input_deterministic` (empty/500-char limit, SSN/OpenAI key/Luhn credit card detection, prompt-injection/jailbreak regexes, off-topic patterns), `check_input_with_llm` (structured `TopicClassification` via `gpt-4o-mini` with last 4 turns of `recent_context`), and `sanitize_output` (blocks system-prompt fingerprints and redacts live env secrets, keys, SSNs, Luhn cards, and file paths). |
| [backend/requirements.txt](backend/requirements.txt) | Explicit Python dependencies (`fastapi`, `uvicorn[standard]`, `langchain`, `langgraph`, `langchain-openai`, `langchain-mcp-adapters`, `langchain-text-splitters`, `mcp`, `numpy`, `python-dotenv`). |
| [backend/entrypoint.sh](backend/entrypoint.sh) | Container startup script: auto-runs `init_db.py` if `data/inventory.db` is missing, auto-runs `init_rag.py` if `data/vector_store.json` is missing and `OPENAI_API_KEY` is set, then executes `uvicorn backend.main:app --host 0.0.0.0 --port 8000 --workers 1`. |
| [backend/Dockerfile](backend/Dockerfile) | `python:3.12-slim` image, normalizes `entrypoint.sh` line endings, runs as non-root `appuser` (UID `1000`), and defines a `HEALTHCHECK` verifying `GET /health` returns `"agent_ready": true`. |

### 2.3 MCP Server & Data Layer (`mcp_server/` & `data/`)

| File | Role & Key Details |
|---|---|
| [mcp_server/server.py](mcp_server/server.py) | Official `mcp.server.fastmcp.FastMCP("RetailInventory")` server configured for both `stdio` and Streamable HTTP (`stateless_http=True`, `json_response=True`, `streamable_http_path="/mcp"`, DNS rebinding check delegated to Caddy). Enforces `_validate_product_id` (`^[A-Za-z0-9_-]{1,32}$`) and `_validate_query` (1–200 chars) on all 5 tools: `get_stock`, `product_search`, `search_knowledge_base`, `forecast_demand`, `optimize_price`. Logs RAG warnings to `sys.stderr` to protect `stdio` JSON-RPC framing. |
| [mcp_server/db.py](mcp_server/db.py) | Parameterized SQLite data access (`get_stock_by_id`, `search_products`) querying `data/inventory.db`. |
| [data/init_db.py](data/init_db.py) | Seeds `data/inventory.db` (`products` table: `id`, `name`, `category`, `stock_quantity`, `price`, `cost_price`, `sales_last_30d`, `seasonality_index`, `competitor_price_avg`) from [data/inventory.csv](data/inventory.csv). |
| [data/init_rag.py](data/init_rag.py) | Splits markdown docs in `data/docs/` ([product_catalog.md](data/docs/product_catalog.md), [return_policy.md](data/docs/return_policy.md)) into 500-char chunks (50 overlap), embeds them with `text-embedding-3-small`, and dumps `data/vector_store.json`. |

### 2.4 Tests, Deployment & CI/CD

| File | Role & Key Details |
|---|---|
| [tests/test_guardrails.py](tests/test_guardrails.py) | `unittest` suite testing valid queries, empty/overlong inputs, prompt injection, PII/secrets, off-topic blocking, context-aware mocked LLM classification, output sanitization, sliding-window rate limiting, and 12-digit session ID / `MemorySaver` helpers. |
| [docker-compose.yml](docker-compose.yml) | Defines `caddy`, `frontend`, and `backend` on isolated `retail-net`, health-gated `depends_on`, host bind mount `./data:/app/data`, Caddy cert volumes, memory limits (`128M` / `768M`), and `json-file` log rotation (`10m` × `3`). |
| [deploy/Caddyfile](deploy/Caddyfile) | Global `default_sni {$SITE_HOST}`, `308` HTTP→HTTPS redirect, Let's Encrypt `shortlived` ACME issuer (`disable_tlsalpn_challenge`), HSTS + security headers, `/mcp*` passthrough, `/api/*` prefix strip + `X-API-Key` injection, and SPA proxy. |
| [../../.github/workflows/deploy-retail-inventory.yml](../../.github/workflows/deploy-retail-inventory.yml) | GitHub Actions workflow at repo root (`.github/workflows/`) running CI validation (`py_compile` + `npm run build`) followed by SSH deployment and public HTTPS health verification. |

---

## 3. Step-by-Step Runtime Workflows

### Workflow A: Container Startup Sequence
1. `docker compose up -d --build` builds `retail-frontend` and `retail-backend` and starts them on `retail-net` (`retail-caddy` waits until both report `service_healthy`).
2. `retail-frontend` starts Nginx and passes `/nginx-health` within ~5 seconds.
3. `retail-backend` runs [backend/entrypoint.sh](backend/entrypoint.sh):
   - Verifies `/app/data/inventory.db` and `/app/data/vector_store.json` exist (initializing them automatically if absent).
   - Launches `uvicorn backend.main:app --host 0.0.0.0 --port 8000 --workers 1`.
4. FastAPI's `lifespan` starts:
   - Spawns `mcp_server/server.py` as a `stdio` child process and initializes the MCP `ClientSession`.
   - Loads all 5 MCP tools dynamically via `load_mcp_tools(_mcp_session)`.
   - Instantiates the LangGraph ReAct agent (`gpt-4o-mini`) with `MemorySaver` checkpointing and the optional `gpt-4o-mini` guardrail classifier.
   - Starts `mcp_server_instance.session_manager.run()` so `/mcp` is live.
5. Docker's `HEALTHCHECK` polls `http://127.0.0.1:8000/health` until `agent_ready == true`, marking `retail-backend` **Healthy**.
6. `retail-caddy` starts, loads or obtains a Let's Encrypt `shortlived` certificate for `SITE_HOST` via `http-01` on port `80`, and begins serving HTTPS on port `443`.

---

### Workflow B: Multi-Turn User Chat Turn (End-to-End)

```mermaid
sequenceDiagram
    actor User
    participant UI as React SPA (App.jsx)
    participant Caddy as Caddy 2 (:443)
    participant API as FastAPI (/chat)
    participant Guard as Guardrails (guardrails.py)
    participant Agent as LangGraph + MemorySaver
    participant MCP as MCP Server (stdio)
    participant Data as SQLite / RAG / OpenAI

    User->>UI: Types "Check stock for P1001"
    UI->>Caddy: POST /api/chat {message, session_id, history}
    Caddy->>API: POST /chat (+ X-API-Key, X-Forwarded-For)

    API->>Guard: 1. SlidingWindowRateLimiter.check(client_ip)
    Note over API,Guard: If exceeded -> HTTP 429 + Retry-After

    API->>Guard: 2. check_input_deterministic(message)
    Note over API,Guard: Checks empty/len, PII/secrets, injection, obvious off-topic

    API->>Guard: 3. check_input_with_llm(message, recent_context)
    Guard->>Data: gpt-4o-mini structured TopicClassification
    Data-->>Guard: {allowed: true, category: "retail_inventory"}

    API->>Agent: 4. ainvoke(messages, thread_id=session_id)
    Note over API,Agent: Replays client history if MemorySaver was reset
    Agent->>Data: OpenAI gpt-4o-mini decides to call get_stock("P1001")
    Agent->>MCP: JSON-RPC tools/call get_stock("P1001")
    MCP->>MCP: _validate_product_id("P1001")
    MCP->>Data: SQLite SELECT * FROM products WHERE id='P1001'
    Data-->>MCP: Row data (stock, price, etc.)
    MCP-->>Agent: Tool output string
    Agent->>Data: OpenAI synthesizes final answer
    Data-->>Agent: Final response text

    API->>Guard: 5. sanitize_output(raw_response)
    Guard-->>API: (safe_response, was_sanitized)
    API-->>Caddy: {response, session_id, guardrail_triggered, guardrail_category}
    Caddy-->>UI: JSON response
    UI->>UI: Update URL -> /s/<12-digit-id> & save to localStorage
    UI-->>User: Render AI reply (or Guardrail Notice badge)
```

When the user immediately follows up with *"Should we discount it?"*:
1. `App.jsx` sends the **same `session_id`** plus prior turns in `history`.
2. `check_input_with_llm` receives the last 4 turns from `MemorySaver` (`recent_context`), understands *"it"* refers to `P1001`, and allows the follow-up.
3. LangGraph loads the thread checkpoint for `session_id`, invokes `optimize_price("P1001")` via MCP, and returns a pricing recommendation grounded in `stock_quantity`, `sales_last_30d * seasonality_index`, `cost_price`, and `competitor_price_avg`.

---

### Workflow C: Direct `/s/<id>` Deep Links & Post-Restart Recovery
1. **Opening `/`** always starts a fresh **New Chat** session with a newly generated 12-digit ID; the URL stays at `/` until the first valid turn completes, then transitions to `/s/<12-digit-id>` via `history.pushState`.
2. **Opening or refreshing `https://<SITE_HOST>/s/123456789012`**:
   - Caddy proxies to `retail-frontend` (Nginx).
   - Nginx serves `/index.html` via SPA fallback (`try_files`).
   - React matches `SESSION_URL_REGEX` and checks `localStorage` first; if found, renders immediately.
   - If opened in another browser or incognito tab (not in `localStorage`), React calls `GET /api/sessions/123456789012`, hydrating the conversation from `MemorySaver` if `exists: true`.
3. **Continuing a saved session after a backend container restart**:
   - `MemorySaver` starts empty after restart, so `_memory.get_tuple(config)` is `None`.
   - `POST /chat` sees `not has_checkpoint and request.history`, replays up to 20 prior turns from the client's `localStorage`, and seamlessly restores multi-turn context.

---

### Workflow D: External MCP Client Access (`POST /mcp`)
1. An external client (MCP Inspector, Cursor, Claude, or `curl`) sends a JSON-RPC `POST https://<SITE_HOST>/mcp` with `Accept: application/json, text/event-stream` and `X-API-Key: <APP_API_KEY>` (or `Authorization: Bearer <APP_API_KEY>`).
2. Caddy matches `handle /mcp*` and forwards the request **without** injecting `APP_API_KEY`.
3. `MCPAuthASGIWrapper` validates the client's API key (allowing CORS `OPTIONS` preflight through) and returns `401` if invalid/missing.
4. `FastMCP`'s stateless Streamable HTTP app executes `tools/list` or `tools/call` (with `_validate_product_id` / `_validate_query`) and returns a direct JSON-RPC response.

---

## 4. Docker Deployment & CI/CD Pipeline

### 4.1 Container Topology & Network Isolation

| Container | Image | Ports | Memory Limit | Storage / Volumes |
|---|---|---|---|---|
| `retail-caddy` | `caddy:2-alpine` | Host `80`, `443/tcp`, `443/udp` | Default (~20 MB) | `./deploy/Caddyfile:ro`, `caddy_data`, `caddy_config` |
| `retail-frontend` | Custom (`node:22-alpine` → `nginx:1.27-alpine`) | Internal `80` only | `128M` | Stateless static files |
| `retail-backend` | Custom (`python:3.12-slim`) | Internal `8000` only | `768M` | `./data:/app/data` (UID `1000` writable) |

All three services share `retail-net` (Docker bridge) and rotate container logs (`json-file`, max `10m` × `3` files) so logs never exhaust VPS disk space.

### 4.2 HTTPS on a Public IP Address (How It Works)
- **Raw IP TLS quirk in Docker**: TLS clients never send an SNI hostname when connecting to a literal IP (`https://162.35.48.236`), so Caddy would otherwise look up a cert for its private Docker bridge IP (`172.x.x.x`) and fail with `tlsv1 alert internal error`. Setting global `default_sni {$SITE_HOST}` instructs Caddy to match the `SITE_HOST` certificate whenever SNI is empty.
- **Let's Encrypt IP Certificates**: Configured via `profile shortlived` (6-day certificates auto-renewed by Caddy) and `disable_tlsalpn_challenge` (forcing clean `http-01` validation on port `80`).
- **Transport Hardening**: Port `80` issues a `308 Permanent Redirect` to HTTPS while preserving `/.well-known/acme-challenge/*`, and port `443` sends `Strict-Transport-Security: max-age=31536000`.

### 4.3 Automated CI/CD Pipeline (GitHub Actions)

```mermaid
flowchart LR
    Push["git push origin master<br/>(paths: Sumit/RetailInventoryMCP/**)"] --> CI["Job 1: ci (ubuntu-latest)<br/>1. python -m py_compile<br/>2. npm ci && npm run build"]
    CI -->|"Passes"| Deploy["Job 2: deploy (concurrency locked)<br/>SSH via VPS_SSH_KEY (Ed25519)"]
    Deploy --> VPS["InterServer VPS (deploy@VPS_HOST)<br/>1. git fetch & git pull --ff-only (GitHub Deploy Key)<br/>2. docker compose up -d --build --remove-orphans<br/>3. docker compose exec -T caddy caddy reload<br/>4. docker image prune -f<br/>5. Internal /health wait (agent_ready == true)"]
    VPS --> Check["External HTTPS Check<br/>GET https://VPS_HOST/api/health"]
```

- **Two-key security model**:
  1. `github_actions_deploy` (`~/.ssh/authorized_keys` on VPS + `VPS_SSH_KEY` GitHub Secret) authorizes **GitHub Actions → VPS**.
  2. `github_pull_key` (`~/.ssh/config` on VPS + Read-Only **Deploy Key** in GitHub) authorizes **VPS → GitHub** for non-interactive `git fetch`/`git pull`.
- **Zero-regression gate**: Broken Python syntax or Vite build errors fail in Job 1 before SSH ever touches your live VPS.

### 4.4 Quick Reference Links
- InterServer VPS full setup & Day-2 runbook: [deploy/DEPLOY_INTERSERVER.md](deploy/DEPLOY_INTERSERVER.md)
- GitHub Actions CI/CD setup & troubleshooting: [deploy/CICD_SETUP.md](deploy/CICD_SETUP.md)
- Project quick-start & API table: [README.md](README.md)
- Deep technical implementation reference: [IMPLEMENTATION.md](IMPLEMENTATION.md)
