# Deploying Retail Inventory AI Assistant to an InterServer Linux VPS with Docker

## Deployment Architecture

```mermaid
flowchart TB
    User["End User Browser"]

    subgraph VPS["InterServer Linux VPS (Ubuntu / Debian + UFW Firewall: 22, 80, 443)"]
        subgraph DockerNet["Docker Bridge Network (retail-net)"]
            Caddy["Caddy 2 Reverse Proxy<br/>(retail-caddy)<br/>Ports 80 / 443 · Auto TLS · Security Headers"]
            Frontend["React + Vite Static UI<br/>(retail-frontend · nginx:alpine)<br/>Internal Port 80"]

            subgraph BackendBox["FastAPI + LangGraph Container (retail-backend · Internal Port 8000)"]
                FastAPI["FastAPI + Uvicorn (1 worker)<br/>POST /chat · GET /health"]
                Agent["LangGraph ReAct Agent"]
                MCP["MCP Server Subprocess<br/>(mcp_server/server.py via stdio)"]
                FastAPI --> Agent
                Agent <-->|"JSON-RPC over stdio"| MCP
            end
        end

        subgraph Volumes["Persistent Host Storage & Docker Volumes"]
            DataVol[("./data Bind Mount<br/>inventory.db (SQLite)<br/>vector_store.json (RAG)")]
            CaddyVol[("caddy_data / caddy_config<br/>Let's Encrypt TLS Certs")]
        end
    end

    OpenAI["OpenAI API (HTTPS)<br/>gpt-4o-mini & text-embedding-3-small"]

    User -->|"HTTP/HTTPS (80/443)"| Caddy
    Caddy -->|"GET / (SPA)"| Frontend
    Caddy -->|"POST /api/chat -> /chat<br/>(injects X-API-Key)"| FastAPI
    Caddy --- CaddyVol
    MCP <-->|"SQLite + RAG Load"| DataVol
    Agent -->|"Outbound HTTPS"| OpenAI
    MCP -->|"Outbound HTTPS (Embeddings)"| OpenAI
```

### Why This Architecture Fits InterServer VPS
- **Single public entry point**: Only Caddy exposes ports `80` and `443`. Neither Nginx (`frontend`) nor FastAPI (`backend`) is bound to public host ports.
- **No leaked API key in browser JS**: Caddy injects `X-API-Key` server-side when proxying `/api/*` to `backend:8000`. Rotating `APP_API_KEY` only requires restarting Caddy/Backend—no frontend rebuild.
- **Co-located MCP subprocess**: Because `mcp_server/server.py` communicates over `stdio`, it runs inside the `backend` container spawned by FastAPI's lifespan handler (`--workers 1`).
- **Automatic HTTPS**: Works immediately on your VPS IP (`SITE_ADDRESS=:80`), and switches to automatic Let's Encrypt TLS the moment you set `SITE_ADDRESS=yourdomain.com`.
- **VPS-friendly footprint**: Fits comfortably on an InterServer 1-slice or 2-slice VPS (~350–500 MB RAM total), with log rotation enabled so container logs never fill disk space.

---

## Step-by-Step InterServer VPS Deployment

### 1. SSH into Your InterServer VPS & Harden the Firewall
```bash
ssh root@YOUR_VPS_IP
```

Update packages and configure UFW so only SSH, HTTP, and HTTPS are open:
```bash
apt update && apt upgrade -y
apt install -y ufw git curl ca-certificates
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable
ufw status
```

### 2. Install Docker Engine & Docker Compose Plugin (Ubuntu/Debian)
```bash
curl -fsSL https://get.docker.com | sh
systemctl enable --now docker
docker --version
docker compose version
```

*(Optional but recommended for 1 GB RAM InterServer slices: add a 2 GB swap file so builds never OOM)*
```bash
fallocate -l 2G /swapfile
chmod 600 /swapfile
mkswap /swapfile
swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

### 3. Deploy the Application Code
Clone your repository onto the VPS (or upload it via `scp`/`rsync`):
```bash
mkdir -p /opt/retail-inventory
cd /opt/retail-inventory
git clone <YOUR_GIT_REPO_URL> .
```

Ensure the `data/` directory is owned by UID `1000` (matching `appuser` inside the backend container):
```bash
chown -R 1000:1000 /opt/retail-inventory/data
```

### 4. Configure Environment Variables
Create `.env` from `.env.example`:
```bash
cp .env.example .env
chmod 600 .env
```

Generate a strong `APP_API_KEY` and edit `.env`:
```bash
openssl rand -hex 32
nano .env
```

Set at minimum:
```env
OPENAI_API_KEY=sk-proj-...
APP_API_KEY=<paste-generated-hex-key>
SITE_ADDRESS=:80
CORS_ORIGINS=http://YOUR_VPS_IP
```

> **Enabling HTTPS with a domain:** Point an `A` record for your domain (e.g. `inventory.yourdomain.com`) to `YOUR_VPS_IP` in your DNS provider, then update `.env`:
> ```env
> SITE_ADDRESS=inventory.yourdomain.com
> CORS_ORIGINS=https://inventory.yourdomain.com
> ```

### 5. Build and Start the Stack
```bash
docker compose up -d --build
```

Watch startup and health status:
```bash
docker compose ps
docker compose logs -f
```

### 6. Verify the Deployment
```bash
# Check backend + MCP agent health through Caddy
curl http://YOUR_VPS_IP/api/health
# Expected: {"status":"ok","agent_ready":true}
```
Open `http://YOUR_VPS_IP` (or `https://yourdomain.com`) in your browser and send a test query like:
> *"What TVs do we have in stock?"*

---

## Day-2 Operations

- **Deploy updates:**
  ```bash
  cd /opt/retail-inventory
  git pull
  docker compose up -d --build
  ```
- **Backup SQLite & RAG data:**
  ```bash
  tar -czf /root/retail-data-backup-$(date +%F).tar.gz -C /opt/retail-inventory data
  ```
- **Rebuild RAG embeddings after editing `data/docs/*.md`:**
  ```bash
  docker compose exec backend python /app/data/init_rag.py
  docker compose restart backend
  ```
- **View logs / troubleshoot:**
  ```bash
  docker compose logs --tail=100 backend
  docker compose logs --tail=100 caddy
  ```
