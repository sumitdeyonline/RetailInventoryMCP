# Retail Inventory Assistant - Implementation Details

This document outlines the technical implementation of the Retail Inventory Assistant, detailing the application architecture, MCP transport design, security model, Docker production deployment on an InterServer Linux VPS, and GitHub Actions CI/CD pipeline.

## System Architecture

The application is built using a decoupled architecture with four layers in production:

1. **Edge Reverse Proxy (Caddy 2)**: Handles public HTTPS (port `443`), automatic Let's Encrypt TLS certificates (including `shortlived` IP certificates), `308` HTTP→HTTPS redirects (port `80`), HSTS/security headers, and server-side `X-API-Key` injection for `/api/*`.
2. **Frontend (React + Vite → Nginx)**: Serves the compiled SPA static bundle over the private Docker bridge network (`retail-net`).
3. **Backend (FastAPI + LangGraph)**: Orchestrates the ReAct AI agent, exposes REST endpoints (`/chat`, `/tools`, `/health`), and mounts the authenticated MCP Streamable HTTP endpoint (`/mcp`).
4. **Model Context Protocol (MCP) Server + Data Layer**: Provides standardized tool access to SQLite (`data/inventory.db`) and the RAG vector store (`data/vector_store.json`) over both internal `stdio` and external Streamable HTTP.

```mermaid
flowchart TB
    User["End User Browser"]
    ExtMCP["External MCP Clients<br/>(Inspector · Cursor · Claude · curl)"]

    subgraph Edge["Caddy 2 Reverse Proxy (Ports 80 / 443)"]
        Caddy["HTTPS Termination · 308 Redirect · HSTS"]
    end

    subgraph Internal["Private Docker Network (retail-net)"]
        FE["React SPA<br/>(nginx:1.27-alpine · :80)"]
        subgraph BE["FastAPI Container (python:3.12-slim · :8000)"]
            API["FastAPI + Uvicorn (1 worker)<br/>/chat · /tools · /health"]
            MCPHttp["Mounted MCP Streamable HTTP<br/>/mcp (MCPAuthASGIWrapper)"]
            Agent["LangGraph ReAct Agent"]
            MCPSub["MCP Subprocess (stdio)<br/>mcp_server/server.py"]
            API --> Agent
            Agent <-->|"JSON-RPC over stdio"| MCPSub
        end
    end

    DB[("SQLite (inventory.db)<br/>+ RAG (vector_store.json)")]
    LLM["OpenAI API<br/>gpt-4o-mini · text-embedding-3-small"]

    User -->|"HTTPS"| Caddy
    ExtMCP -->|"HTTPS /mcp + API Key"| Caddy
    Caddy -->|"/"| FE
    Caddy -->|"/api/* -> /* (+ X-API-Key)"| API
    Caddy -->|"/mcp*"| MCPHttp
    MCPSub <--> DB
    MCPHttp <--> DB
    Agent --> LLM
    MCPSub --> LLM
    MCPHttp --> LLM
```

---

## 1. Frontend Implementation

- **Framework**: React 19 initialized via Vite (`frontend/`).
- **Styling**: Vanilla CSS with CSS variables (dark mode, glassmorphism, micro-animations).
- **API Integration**: [frontend/src/App.jsx](frontend/src/App.jsx) calls `import.meta.env.VITE_API_URL || '/api/chat'` via native `fetch` and only attaches `X-API-Key` when `VITE_APP_API_KEY` is explicitly defined (local development). In production behind Caddy, same-origin `/api/chat` requests avoid CORS issues and never leak `APP_API_KEY` into the browser JS bundle.
- **Dev Proxy & Production Container**:
  - [frontend/vite.config.js](frontend/vite.config.js) proxies `/api/*` → `http://localhost:8000/*` during local `npm run dev`.
  - [frontend/Dockerfile](frontend/Dockerfile) builds static assets in `node:22-alpine` and serves them in `nginx:1.27-alpine` using [frontend/nginx.conf](frontend/nginx.conf) (SPA fallback + `/nginx-health` healthcheck).

---

## 2. Backend Orchestration (FastAPI & LangGraph)

- **FastAPI Endpoints** ([backend/main.py](backend/main.py)):
  - `GET /health` — Returns `{"status": "ok"|"initializing", "agent_ready": bool}` for Docker `HEALTHCHECK` and CI/CD verification.
  - `GET /tools` — Protected by `X-API-Key`; returns a JSON list of all MCP tools and input schemas discovered via the active MCP session.
  - `POST /chat` — Protected by `X-API-Key`; validates input (`max_length=500`) and invokes the LangGraph agent.
  - `POST /mcp` — Mounted at `/` via `MCPAuthASGIWrapper(mcp_server_instance.streamable_http_app())` so `/mcp` responds directly without `307` trailing-slash redirects.
- **Lifecycle Management**:
  - Spawns `mcp_server/server.py` using `sys.executable` (works identically in local `.venv` and inside Docker containers) over `mcp.client.stdio.stdio_client`.
  - Runs `mcp_server_instance.session_manager.run()` inside FastAPI's `lifespan` context so the mounted Streamable HTTP MCP endpoint shares the application lifecycle cleanly.
- **LangGraph Agent**:
  - Uses `create_react_agent` with `ChatOpenAI(model="gpt-4o-mini")` and dynamically loads tools via `langchain_mcp_adapters.tools.load_mcp_tools`.
- **Container Entrypoint** ([backend/entrypoint.sh](backend/entrypoint.sh)):
  - Auto-initializes `data/inventory.db` via `init_db.py` and `data/vector_store.json` via `init_rag.py` if missing on first boot, then starts `uvicorn backend.main:app --host 0.0.0.0 --port 8000 --workers 1`.

---

## 3. Model Context Protocol (MCP) Server

- **Official MCP Python SDK**: Uses `mcp.server.fastmcp.FastMCP` ([mcp_server/server.py](mcp_server/server.py)).
- **Dual Transport Support**:
  - **`stdio`**: Used when spawned as a child process by `backend/main.py` or inspected locally with `@modelcontextprotocol/inspector`. Warnings are printed to `sys.stderr` so JSON-RPC `stdout` framing is never corrupted.
  - **Streamable HTTP (`/mcp`)**: Configured with `stateless_http=True`, `json_response=True`, and `streamable_http_path="/mcp"` so external HTTP MCP clients and `curl` can call `tools/list` and `tools/call` without sticky session state. DNS rebinding protection in `TransportSecuritySettings` is disabled at the SDK layer because Caddy enforces HTTPS, exact host routing, and API-key auth at the edge.
- **RAG Architecture**: Loads `data/vector_store.json` into `InMemoryVectorStore` with `OpenAIEmbeddings(model="text-embedding-3-small")` and cosine similarity via `numpy`.
- **Exposed Tools**:
  1. `get_stock(product_id: str)` — Returns current stock level and price for a product ID.
  2. `product_search(query: str)` — Performs a SQL `LIKE` search against product names and categories.
  3. `search_knowledge_base(query: str)` — Semantic similarity search (`k=3`) across markdown docs (`data/docs/`).
  4. `forecast_demand(product_id: str)` — Computes a 30-day demand forecast (`sales_last_30d * seasonality_index`).
  5. `optimize_price(product_id: str)` — Recommends clearance/mild discounts, hold, or mild/premium markups by comparing `stock_quantity` against forecasted demand, bounded by `cost_price` and `competitor_price_avg`.

---

## 4. Data Layer

- **SQLite Database**: `data/inventory.db` (persisted via `./data:/app/data` host bind mount in Docker).
- **Schema (`products` table)**:
  - `id` (TEXT, Primary Key), `name` (TEXT), `category` (TEXT)
  - `stock_quantity` (INTEGER), `price` (REAL), `cost_price` (REAL)
  - `sales_last_30d` (INTEGER), `seasonality_index` (REAL), `competitor_price_avg` (REAL)
- **Initialization**: `data/init_db.py` loads `data/inventory.csv`; `data/init_rag.py` chunks `data/docs/*.md` and saves embeddings to `data/vector_store.json`.

---

## 5. Security & Environment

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
  - `CORS_ORIGINS` is explicitly configured via environment variable rather than wildcards.

---

## 6. Production Deployment (InterServer VPS + Docker + GitHub Actions)

- **Docker Stack** ([docker-compose.yml](docker-compose.yml)): Orchestrates `retail-caddy`, `retail-frontend`, and `retail-backend` with `depends_on: condition: service_healthy`, memory limits, and `json-file` log rotation. Full setup instructions are in [deploy/DEPLOY_INTERSERVER.md](deploy/DEPLOY_INTERSERVER.md).
- **Automated CI/CD** (`.github/workflows/deploy-retail-inventory.yml` at repo root):
  - Triggers on pushes to `master` modifying `Sumit/RetailInventoryMCP/**` (or manual `workflow_dispatch`).
  - **CI Job**: Validates Python syntax (`py_compile`) and frontend build (`npm ci && npm run build`).
  - **Deploy Job**: SSHes into the InterServer VPS using a dedicated Ed25519 deploy key (`VPS_SSH_KEY`), pulls `master` via a read-only GitHub Deploy Key, rebuilds containers (`docker compose up -d --build --remove-orphans`), reloads Caddy, prunes dangling images, and verifies `https://<VPS_HOST>/api/health` returns `"agent_ready": true`.
  - Full setup instructions are in [deploy/CICD_SETUP.md](deploy/CICD_SETUP.md).

---

## 7. Alternative Cloud Strategy (Google Cloud Platform)

If you later migrate from a single VPS to managed serverless infrastructure on GCP:
- **Frontend**: Host compiled Vite static assets (`frontend/dist/`) on Firebase Hosting or Cloud Storage + Cloud CDN.
- **Backend + MCP**: Deploy `backend/Dockerfile` to **Cloud Run**, storing `OPENAI_API_KEY` and `APP_API_KEY` in **Google Secret Manager**.
- **Data Layer**: Migrate SQLite (`mcp_server/db.py`) to **Cloud SQL (PostgreSQL)** and store RAG embeddings in pgvector or Cloud Storage so stateless Cloud Run instances can scale horizontally.
