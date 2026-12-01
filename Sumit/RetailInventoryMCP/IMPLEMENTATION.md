# Retail Inventory Assistant - Implementation Details

This document outlines the technical implementation of the Retail Inventory Assistant, detailing the application architecture, multi-turn session memory, multi-layer guardrails, MCP transport design, test suite, Docker production deployment on an InterServer Linux VPS, and GitHub Actions CI/CD pipeline.

## System Architecture

The application is built using a decoupled four-layer architecture in production:

1. **Edge Reverse Proxy (Caddy 2)**: Handles public HTTPS (port `443`), automatic Let's Encrypt TLS certificates (including `shortlived` IP certificates), `308` HTTP→HTTPS redirects (port `80`), HSTS/security headers, and server-side `X-API-Key` injection for `/api/*`.
2. **Frontend (React 19 + Vite → Nginx)**: Serves the compiled light-theme SPA with `/s/<session_id>` History API routing, a collapsible **Recent Searches** session sidebar (`localStorage`), **New Chat** / delete / clear session management, and **Guardrail Notice** UI indicators.
3. **Backend (FastAPI + Guardrails + LangGraph)**: Enforces rate limiting, deterministic & LLM input guardrails, output sanitization, and LangGraph `MemorySaver` multi-turn session checkpointing; exposes REST endpoints (`/chat`, `/sessions`, `/sessions/{id}`, `/tools`, `/health`) and mounts the authenticated MCP Streamable HTTP endpoint (`/mcp`).
4. **Model Context Protocol (MCP) Server + Data Layer**: Provides validated, standardized tool access to SQLite (`data/inventory.db`) and the RAG vector store (`data/vector_store.json`) over both internal `stdio` and external Streamable HTTP.

```mermaid
flowchart TB
    User["End User Browser<br/>(localStorage Chat Sessions)"]
    ExtMCP["External MCP Clients<br/>(Inspector · Cursor · Claude · curl)"]

    subgraph Edge["Caddy 2 Reverse Proxy (Ports 80 / 443)"]
        Caddy["HTTPS Termination · 308 Redirect · HSTS"]
    end

    subgraph Internal["Private Docker Network (retail-net)"]
        FE["React SPA<br/>(nginx:1.27-alpine · :80 · / & /s/&lt;id&gt;)"]
        subgraph BE["FastAPI Container (python:3.12-slim · :8000)"]
            API["FastAPI + Uvicorn (1 worker)<br/>/chat · /sessions · /tools · /health"]
            Guard["Guardrails (backend/guardrails.py)<br/>Rate Limit · Input Rules · LLM Classifier · Output Redaction"]
            Mem["LangGraph MemorySaver<br/>(thread_id = session_id)"]
            MCPHttp["Mounted MCP Streamable HTTP<br/>/mcp (MCPAuthASGIWrapper)"]
            Agent["LangGraph ReAct Agent"]
            MCPSub["MCP Subprocess (stdio)<br/>mcp_server/server.py"]
            API --> Guard
            Guard --> Agent
            Agent <--> Mem
            Agent <-->|"JSON-RPC over stdio"| MCPSub
        end
    end

    DB[("SQLite (inventory.db)<br/>+ RAG (vector_store.json)")]
    LLM["OpenAI API<br/>gpt-4o-mini · text-embedding-3-small"]

    User -->|"HTTPS"| Caddy
    ExtMCP -->|"HTTPS /mcp + API Key"| Caddy
    Caddy -->|"/ & /s/&lt;id&gt;"| FE
    Caddy -->|"/api/* -> /* (+ X-API-Key)"| API
    Caddy -->|"/mcp*"| MCPHttp
    MCPSub <--> DB
    MCPHttp <--> DB
    Guard --> LLM
    Agent --> LLM
    MCPSub --> LLM
    MCPHttp --> LLM
```

---

## 1. Frontend Implementation

- **Framework & Styling**: React 19 + Vite (`frontend/`) styled with Vanilla CSS variables ([frontend/src/index.css](frontend/src/index.css)) using a clean light theme (`#eef2f6` page background, `#ffffff` panel, `#f8fafc` sidebar, `#2563eb` blue accent) in a responsive two-pane layout (`app-shell` with collapsible sidebar and chat workspace).
- **Multi-Session Chat History & `/s/<session_id>` URL Routing** ([frontend/src/App.jsx](frontend/src/App.jsx)):
  - Generates random 12-digit numeric session IDs (`crypto.getRandomValues`) for clean `/s/<session_id>` URLs and syncs URLs via `window.history.pushState` / `replaceState` with full `popstate` (browser Back/Forward) support.
  - Opening root (`/`) always starts a fresh **New Chat** session; opening a `/s/<session_id>` link directly loads from `localStorage` if present, or hydrates remotely via `GET /api/sessions/{session_id}` if opened in a fresh tab or browser.
  - Persists up to `20` sessions in browser `localStorage` under `retail_inventory_sessions` (`id`, `title`, `messages`, `createdAt`, `updatedAt`).
  - Sidebar items (`<a href="/s/...">`) and **New Chat** links (`<a href="/">`) natively support `Ctrl`/`Cmd`/middle-click to open in a new tab, plus per-session removal (`DELETE /api/sessions/{id}`) and **Clear** all sessions.
  - Sends `session_id` plus up to `20` prior non-guardrail turns (`history`) on each `POST /api/chat` call so backend memory can rehydrate automatically after a server restart.
  - Skips saving sessions to **Recent Searches** if the only turn was blocked for `pii_or_secret` or `prompt_injection`.
- **Guardrail UX & Input Limits**:
  - Displays a **Guardrail Notice** badge (`ShieldAlert`) on blocked, sanitized, or HTTP `429` rate-limited responses.
  - Enforces `maxLength={500}` and displays a live character counter starting at `400` characters.
- **API Routing & Containerization**:
  - Defaults to relative `/api/chat` (configurable via `VITE_API_URL`) and only sends `X-API-Key` when `VITE_APP_API_KEY` is explicitly set (local dev). In production, Caddy injects `X-API-Key` server-side so secrets are never bundled into frontend JS.
  - [frontend/vite.config.js](frontend/vite.config.js) proxies `/api/*` → `http://localhost:8000/*` during local `npm run dev`.
  - [frontend/Dockerfile](frontend/Dockerfile) builds static assets in `node:22-alpine` and serves them in `nginx:1.27-alpine` using [frontend/nginx.conf](frontend/nginx.conf) (SPA fallback + `/nginx-health`).

---

## 2. Backend Orchestration & Session Memory

- **FastAPI Endpoints** ([backend/main.py](backend/main.py)):
  - `GET /health` — Returns `{"status": "ok"|"initializing", "agent_ready": bool}` for Docker `HEALTHCHECK` and CI/CD verification.
  - `POST /sessions` — Protected by `X-API-Key`; generates a random 12-digit numeric `session_id` (`secrets.randbelow`) for `/s/<session_id>` URLs.
  - `GET /sessions/{session_id}` — Protected by `X-API-Key`; validates `session_id` and returns `{ session_id, exists, title, messages }` from `MemorySaver` (`_get_stored_session_messages`) to support direct `/s/<id>` page loads.
  - `DELETE /sessions/{session_id}` — Protected by `X-API-Key`; validates `session_id` (`^[A-Za-z0-9_-]{1,64}$`) and clears its `MemorySaver` thread.
  - `GET /tools` — Protected by `X-API-Key`; returns a JSON list of all MCP tools and input schemas from the active MCP session.
  - `POST /chat` — Protected by `X-API-Key`; accepts `{ message, session_id?, history? }` and returns `{ response, session_id, guardrail_triggered, guardrail_category? }` after running the full guardrail + agent pipeline.
  - `POST /mcp` — Mounted at `/` via `MCPAuthASGIWrapper(mcp_server_instance.streamable_http_app())` so `/mcp` responds directly without `307` trailing-slash redirects.
- **Multi-Turn Session Memory**:
  - Uses LangGraph's `MemorySaver` checkpointer (`create_react_agent(llm, tools=mcp_tools, prompt=system_prompt, checkpointer=_memory)`) keyed by `configurable.thread_id = session_id`.
  - On each turn, checks `_memory.get_tuple(config)`; if no server checkpoint exists (e.g., after a container restart) and the client provided `history`, replays up to `20` prior turns before appending the latest user message.
- **Lifecycle Management**:
  - Spawns `mcp_server/server.py` using `sys.executable` over `mcp.client.stdio.stdio_client`.
  - Runs `mcp_server_instance.session_manager.run()` inside FastAPI's `lifespan` context so the mounted Streamable HTTP MCP endpoint shares the application lifecycle cleanly.
- **Container Entrypoint** ([backend/entrypoint.sh](backend/entrypoint.sh)):
  - Auto-initializes `data/inventory.db` via `init_db.py` and `data/vector_store.json` via `init_rag.py` if missing on first boot, then starts `uvicorn backend.main:app --host 0.0.0.0 --port 8000 --workers 1`.

---

## 3. Guardrails Architecture

Implemented in [backend/guardrails.py](backend/guardrails.py) and wired into `POST /chat` in four ordered stages:

1. **Sliding-Window Rate Limiter (`SlidingWindowRateLimiter`)**:
   - In-memory per-client IP tracker keyed by the first IP in `X-Forwarded-For` (falling back to `request.client.host`).
   - Configurable via `RATE_LIMIT_REQUESTS` (default `30`) and `RATE_LIMIT_WINDOW_SECONDS` (default `60`). Rejects excess traffic with HTTP `429` and a `Retry-After` header.
2. **Deterministic Pre-LLM Input Guardrails (`check_input_deterministic`)**:
   - Rejects empty inputs (`empty_input`) and messages exceeding `MAX_MESSAGE_LENGTH = 500` (`length_exceeded`).
   - Detects and blocks sensitive inputs (`pii_or_secret`): SSNs (`\d{3}-\d{2}-\d{4}`), OpenAI API keys (`sk-...`), and Luhn-validated credit card numbers (13–19 digits).
   - Blocks prompt injection, jailbreak personas, special control tokens (`<|im_start|>`, `### system:`), and system-prompt extraction attempts (`prompt_injection`).
   - Blocks obvious off-topic requests (coding, poems/jokes, political voting, medical/legal advice) immediately without spending LLM tokens (`off_topic`).
3. **Context-Aware Semantic LLM Classifier (`check_input_with_llm`)**:
   - Enabled by default (`ENABLE_LLM_GUARDRAIL=true`); uses `ChatOpenAI(model="gpt-4o-mini", temperature=0)` with structured Pydantic output (`TopicClassification`).
   - Receives up to the last `4` turns of session context (`_extract_recent_session_context`) so brief follow-ups like *"what about its price?"* or *"can it be returned?"* pass cleanly while subtle off-topic or injection prompts are blocked.
   - Fails open to deterministic checks + the agent's system prompt rules if a transient API error occurs.
4. **Output Sanitization (`sanitize_output`)**:
   - Replaces empty outputs with a safe fallback message.
   - Blocks responses containing system-prompt fingerprints.
   - Redacts live `APP_API_KEY` and `OPENAI_API_KEY` env values, OpenAI key patterns (`[REDACTED_API_KEY]`), SSNs (`[REDACTED_SSN]`), Luhn-valid credit cards (`[REDACTED_CARD]`), secret env assignments (`[REDACTED_SECRET]`), and internal Windows/Linux file paths (`[REDACTED_PATH]`).

---

## 4. Model Context Protocol (MCP) Server

- **Official MCP Python SDK**: Uses `mcp.server.fastmcp.FastMCP` ([mcp_server/server.py](mcp_server/server.py)).
- **Dual Transport Support**:
  - **`stdio`**: Used when spawned as a child process by `backend/main.py` or inspected locally with `@modelcontextprotocol/inspector`. Warnings log to `sys.stderr` so JSON-RPC `stdout` framing is never corrupted.
  - **Streamable HTTP (`/mcp`)**: Configured with `stateless_http=True`, `json_response=True`, and `streamable_http_path="/mcp"`. DNS rebinding protection in `TransportSecuritySettings` is disabled at the SDK layer because Caddy enforces HTTPS, exact host routing, and API-key auth at the edge.
- **Tool-Level Input Validation**:
  - `_validate_product_id` enforces `^[A-Za-z0-9_-]{1,32}$` on `get_stock`, `forecast_demand`, and `optimize_price`.
  - `_validate_query` enforces non-empty queries up to `200` characters on `product_search` and `search_knowledge_base`.
- **RAG Architecture**: Loads `data/vector_store.json` into `InMemoryVectorStore` with `OpenAIEmbeddings(model="text-embedding-3-small")` and cosine similarity via `numpy`.
- **Exposed Tools**:
  1. `get_stock(product_id: str)` — Current stock level and price for a product ID.
  2. `product_search(query: str)` — SQL `LIKE` search against product names and categories.
  3. `search_knowledge_base(query: str)` — Semantic similarity search (`k=3`) across markdown docs (`data/docs/`).
  4. `forecast_demand(product_id: str)` — 30-day demand forecast (`sales_last_30d * seasonality_index`).
  5. `optimize_price(product_id: str)` — Dynamic clearance/mild discount, hold, or mild/premium markup recommendation bounded by `cost_price` and `competitor_price_avg`.

---

## 5. Data Layer & Testing

- **SQLite Database**: `data/inventory.db` (persisted via `./data:/app/data` host bind mount in Docker) containing the `products` table (`id`, `name`, `category`, `stock_quantity`, `price`, `cost_price`, `sales_last_30d`, `seasonality_index`, `competitor_price_avg`).
- **Initialization Scripts**: `data/init_db.py` loads `data/inventory.csv`; `data/init_rag.py` chunks `data/docs/*.md` and persists embeddings to `data/vector_store.json`.
- **Unit Test Suite** ([tests/test_guardrails.py](tests/test_guardrails.py)):
  - Run via `python -m unittest discover -s tests -v`.
  - Covers valid retail queries, empty/overlong blocking, prompt injection blocking, PII/secret blocking (SSN, OpenAI key, Luhn credit card), off-topic blocking, context-aware LLM semantic classification (with mocked structured LLM), output sanitization, sliding-window rate limiting, and 12-digit session ID generation / `MemorySaver` message retrieval & cleanup helpers.

---

## 6. Security & Environment

- **Secrets Management**: `OPENAI_API_KEY` and `APP_API_KEY` live strictly in `.env` (`chmod 600`, excluded from Git and `.dockerignore`) and are never baked into Docker images or frontend JS.
- **Layered API Authentication**:
  - Web UI calls `/api/*` → Caddy strips `/api` and injects `X-API-Key` server-side before forwarding to internal `backend:8000`.
  - External MCP calls `/mcp` → Caddy forwards client headers directly; `MCPAuthASGIWrapper` enforces `X-API-Key` or `Authorization: Bearer <APP_API_KEY>` (allowing CORS preflight `OPTIONS` through).
- **Transport Security**:
  - Caddy (`deploy/Caddyfile`) enforces `308` HTTP→HTTPS redirects, `Strict-Transport-Security` (HSTS), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy`.
  - Supports Let's Encrypt `shortlived` certificates directly on a public IP (`default_sni {$SITE_HOST}` + `disable_tlsalpn_challenge`) as well as standard domain certificates.
- **Container & Host Hardening**:
  - `retail-backend` runs as non-root `appuser` (UID `1000`).
  - Only ports `22`, `80`, and `443` are open in UFW; `frontend` and `backend` are unreachable directly from the internet.
  - `CORS_ORIGINS` is configured via environment variable (`POST`, `OPTIONS`, `GET`, `DELETE`) rather than wildcards.

---

## 7. Production Deployment (InterServer VPS + Docker + GitHub Actions)

- **Docker Stack** ([docker-compose.yml](docker-compose.yml)): Orchestrates `retail-caddy`, `retail-frontend`, and `retail-backend` with `depends_on: condition: service_healthy`, memory limits, and `json-file` log rotation. Full setup instructions are in [deploy/DEPLOY_INTERSERVER.md](deploy/DEPLOY_INTERSERVER.md).
- **Automated CI/CD** (`.github/workflows/deploy-retail-inventory.yml` at repo root):
  - Triggers on pushes to `master` modifying `Sumit/RetailInventoryMCP/**` (or manual `workflow_dispatch`).
  - **CI Job**: Validates Python syntax (`py_compile`) and frontend build (`npm ci && npm run build`).
  - **Deploy Job**: SSHes into the InterServer VPS using a dedicated Ed25519 deploy key (`VPS_SSH_KEY`), pulls `master` via a read-only GitHub Deploy Key, rebuilds containers (`docker compose up -d --build --remove-orphans`), reloads Caddy, prunes dangling images, and verifies `https://<VPS_HOST>/api/health` returns `"agent_ready": true`.
  - Full setup instructions are in [deploy/CICD_SETUP.md](deploy/CICD_SETUP.md).

---

## 8. Alternative Cloud Strategy (Google Cloud Platform)

If you later migrate from a single VPS to managed serverless infrastructure on GCP:
- **Frontend**: Host compiled Vite static assets (`frontend/dist/`) on Firebase Hosting or Cloud Storage + Cloud CDN.
- **Backend + MCP**: Deploy `backend/Dockerfile` to **Cloud Run**, storing `OPENAI_API_KEY` and `APP_API_KEY` in **Google Secret Manager**.
- **Data Layer & Session State**: Migrate SQLite (`mcp_server/db.py`) to **Cloud SQL (PostgreSQL)**, store RAG embeddings in pgvector or Cloud Storage, and replace in-memory `MemorySaver` / `SlidingWindowRateLimiter` with Redis or Postgres-backed LangGraph checkpointers so stateless Cloud Run instances can scale horizontally.
