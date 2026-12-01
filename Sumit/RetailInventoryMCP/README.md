# Retail Inventory AI Assistant

A full-stack, AI-powered Retail Inventory Assistant built with a **React (Vite)** frontend, a **FastAPI + LangGraph** backend with **multi-layer AI guardrails** and **multi-turn session memory**, and a **Model Context Protocol (MCP)** server supporting **Demand Forecasting**, **Price Optimization**, and **Knowledge Base Search (RAG)**. Containerized with Docker Compose, fronted by **Caddy 2 (automatic HTTPS)**, and deployed automatically to an InterServer Linux VPS via **GitHub Actions**.

## Key Features

- **Multi-Turn Conversational Sessions, `/s/<id>` URLs & Local History**: Clean light-theme UI with a collapsible **Recent Searches** sidebar persisted in browser `localStorage` (up to 20 sessions). Opening `/` starts a fresh **New Chat**, while each conversation gets a random 12-digit numeric `/s/<session_id>` URL supporting browser Back/Forward, new-tab opening (`Ctrl`/`Cmd`/middle-click), and remote hydration (`GET /api/sessions/{id}`) alongside backend LangGraph `MemorySaver` checkpointing and client-history rehydration after server restarts.
- **Multi-Layer Guardrails & Rate Limiting**:
  - Per-client IP sliding-window rate limiter (`429 Too Many Requests` + `Retry-After`).
  - Fast deterministic input guardrails blocking empty/overlong messages (`> 500` chars), PII/secrets (SSNs, OpenAI keys, Luhn-validated credit cards), prompt injections/jailbreaks, and obvious off-topic queries.
  - Context-aware semantic LLM classifier (`gpt-4o-mini`, configurable via `ENABLE_LLM_GUARDRAIL`) that permits retail follow-ups while blocking subtle off-topic or adversarial prompts.
  - Output sanitization redacting leaked secrets, system-prompt fingerprints, PII, and internal file paths.
  - UI **Guardrail Notice** badges and live input character counter (`400–500`).
- **Dual-Transport MCP Server**: Runs as a local `stdio` subprocess for the LangGraph agent and is mounted over authenticated **Streamable HTTP** at `/mcp` for external MCP clients, with input validation across all tools.

## Project Structure

- **`frontend/`**: Light-theme React 19 + Vite chat UI with collapsible Recent Searches sidebar, `/s/<session_id>` URL routing, Guardrail Notice badges, and multi-stage Docker build (`node:22-alpine` → `nginx:1.27-alpine`).
- **`backend/`**: FastAPI + LangGraph orchestrator (`main.py`) and guardrails module (`guardrails.py`) exposing `/chat`, `/sessions` (`POST`, `GET`, `DELETE`), `/health`, `/tools`, and the mounted MCP Streamable HTTP endpoint (`/mcp`).
- **`mcp_server/`**: FastMCP server (`server.py`, with input validation) and SQLite helper (`db.py`) supporting both `stdio` and Streamable HTTP (`/mcp`).
- **`tests/`**: Unit test suite (`test_guardrails.py`) covering deterministic guardrails, context-aware LLM semantic guardrails, output sanitization, sliding-window rate limiting, and session memory helpers.
- **`data/`**: Mock inventory CSV (`inventory.csv`), SQLite database (`inventory.db`), knowledge base markdown docs (`docs/`), precomputed RAG embeddings (`vector_store.json`), and initialization scripts (`init_db.py`, `init_rag.py`).
- **`deploy/`**: Reverse proxy config (`Caddyfile`), InterServer deployment runbook ([DEPLOY_INTERSERVER.md](deploy/DEPLOY_INTERSERVER.md)), and automated CI/CD setup ([CICD_SETUP.md](deploy/CICD_SETUP.md)).
- **`docker-compose.yml` & `.env.example`**: Production multi-container stack (`caddy`, `frontend`, `backend`).
- **`.github/workflows/deploy-retail-inventory.yml`** *(at repository root)*: Automated CI checks + SSH deployment to InterServer VPS on push to `master`.

---

## Exposed MCP Tools

1. `get_stock(product_id)` — Current stock quantity and price for a validated product ID (e.g. `P1001`).
2. `product_search(query)` — Search products by name or category (max 200 chars).
3. `search_knowledge_base(query)` — Semantic RAG search across store policies and product specs (`data/docs/`).
4. `forecast_demand(product_id)` — 30-day demand forecast based on historical sales and seasonality index.
5. `optimize_price(product_id)` — Dynamic discount/markup recommendation bounded by cost and competitor pricing.

---

## API Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /api/health` | Public | Backend & MCP agent readiness (`{"status":"ok","agent_ready":true}`) |
| `POST /api/chat` | Caddy-injected `X-API-Key` | Multi-turn chat (`message`, `session_id`, optional `history`) with guardrails |
| `POST /api/sessions` | Caddy-injected `X-API-Key` | Create a fresh 12-digit numeric `session_id` for `/s/<id>` URLs |
| `GET /api/sessions/{id}` | Caddy-injected `X-API-Key` | Fetch stored messages and title from `MemorySaver` (for direct `/s/<id>` loads) |
| `DELETE /api/sessions/{id}` | Caddy-injected `X-API-Key` | Clear backend `MemorySaver` state for a session |
| `GET /api/tools` | Caddy-injected `X-API-Key` | REST JSON list of available MCP tools and schemas |
| `POST /mcp` | Client `X-API-Key` or `Bearer` | Standard MCP Streamable HTTP JSON-RPC endpoint (`tools/list`, `tools/call`) |

---

## Option 1: Production Deployment (Docker on InterServer Linux VPS)

The production stack runs behind **Caddy 2** with automatic Let's Encrypt HTTPS (supporting both public IP addresses via the `shortlived` ACME profile and custom domains), `308` HTTP→HTTPS redirects, and HSTS.

1. Copy `.env.example` to `.env` and fill in `OPENAI_API_KEY`, `APP_API_KEY`, `SITE_HOST` (bare public IP or domain), and `CORS_ORIGINS`.
2. Start the stack:
   ```bash
   docker compose up -d --build
   ```
3. Verify health & tools:
   ```bash
   curl https://<YOUR_SITE_HOST>/api/health
   curl https://<YOUR_SITE_HOST>/api/tools
   ```

For full VPS provisioning, UFW firewall setup, HTTPS on a bare IP, and Day-2 operations, see [deploy/DEPLOY_INTERSERVER.md](deploy/DEPLOY_INTERSERVER.md).
For automated GitHub Actions deployments on `git push`, see [deploy/CICD_SETUP.md](deploy/CICD_SETUP.md).

---

## Option 2: Local Development & Testing

### 1. Initialize Python Environment & Data
From the `RetailInventoryMCP/` directory:
```bash
python -m venv .venv
source .venv/bin/activate        # Windows PowerShell: .venv\Scripts\Activate.ps1

pip install -r backend/requirements.txt

# Seed SQLite database and build RAG vector store
python data/init_db.py
python data/init_rag.py
```

### 2. Run the FastAPI + LangGraph Backend
```bash
cp backend/.env.example backend/.env
# Add OPENAI_API_KEY and APP_API_KEY to backend/.env
# Optional: ENABLE_LLM_GUARDRAIL=true, RATE_LIMIT_REQUESTS=30, RATE_LIMIT_WINDOW_SECONDS=60

uvicorn backend.main:app --host 0.0.0.0 --port 8000 --reload
```
*The backend runs on `http://localhost:8000` and spawns `mcp_server/server.py` automatically using the active Python interpreter (`sys.executable`).*

### 3. Run the React Chat UI
In a second terminal:
```bash
cd frontend
npm install
echo "VITE_APP_API_KEY=your_matching_app_api_key" > .env.local
npm run dev
```
Open `http://localhost:5173`. Vite proxies `/api/*` requests directly to `http://localhost:8000/*`.

### 4. Run Unit Tests
From `RetailInventoryMCP/` (with your virtual environment active):
```bash
python -m unittest discover -s tests -v
```

---

## Connecting Directly to the MCP Server

### Remote HTTPS (Production Streamable HTTP)
- **MCP Endpoint:** `https://<YOUR_SITE_HOST>/mcp`
- **Authentication:** `X-API-Key: <APP_API_KEY>` or `Authorization: Bearer <APP_API_KEY>`

List available tools via `curl`:
```bash
curl -X POST https://<YOUR_SITE_HOST>/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-API-Key: YOUR_APP_API_KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Call a tool via `curl`:
```bash
curl -X POST https://<YOUR_SITE_HOST>/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer YOUR_APP_API_KEY" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"product_search","arguments":{"query":"TV"}}}'
```

### Local stdio Testing (MCP Inspector)
```bash
npx @modelcontextprotocol/inspector .venv/bin/python mcp_server/server.py
```
