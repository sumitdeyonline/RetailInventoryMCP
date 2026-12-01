# Automated Deployment Setup (GitHub Actions -> InterServer VPS)

Every push to `master` that changes files under `Sumit/RetailInventoryMCP/**` (or the workflow itself) automatically runs CI validation and deploys to your InterServer VPS via `.github/workflows/deploy-retail-inventory.yml` at the repository root.

## CI/CD Architecture

```mermaid
flowchart LR
    Dev["Developer<br/>git push origin master"] --> GH["GitHub Repo<br/>sumitdeyonline/RetailInventoryMCP"]
    GH -->|"Trigger on<br/>Sumit/RetailInventoryMCP/**"| CI["Job 1: CI Checks (ubuntu-latest)<br/>1. Python syntax check (py_compile)<br/>2. Frontend Vite build (npm ci && npm run build)"]
    CI -->|"Only if CI passes"| Deploy["Job 2: Deploy via SSH<br/>(Ed25519 Deploy Key in GitHub Secrets)"]
    Deploy -->|"SSH to deploy@162.35.48.236"| VPS["InterServer VPS<br/>1. git fetch & git pull --ff-only (via GitHub Deploy Key)<br/>2. docker compose up -d --build --remove-orphans<br/>3. caddy reload (exec -T)<br/>4. docker image prune -f<br/>5. Internal /health readiness check"]
    VPS --> Verify["Public HTTPS Verification<br/>GET https://162.35.48.236/api/health<br/>Assert agent_ready == true"]
```

### What Happens to Live Chat Sessions During a Deploy?
- Backend `MemorySaver` checkpoints live in `retail-backend`'s process memory and reset when the backend container recreates during a deploy (so `GET /api/sessions/{session_id}` will return `exists: false` for pre-deploy sessions if opened from a fresh browser without local storage).
- On the user's existing browser, the React frontend stores up to **20 sessions** in `localStorage` (with their `/s/<12-digit-id>` URLs) and sends prior `history` (up to 20 turns) whenever the backend has no checkpoint for a `session_id`, so users can seamlessly continue existing sessions right after a deployment with zero context loss.

### Two Distinct SSH Keys Used
To keep permissions cleanly separated:
1. **`~/.ssh/github_actions_deploy` (GitHub Actions → VPS)**: Lets GitHub Actions SSH into `deploy@YOUR_VPS_IP`. Public key goes in VPS `~/.ssh/authorized_keys`; private key goes in GitHub Secret `VPS_SSH_KEY`.
2. **`~/.ssh/github_pull_key` (VPS → GitHub)**: Lets the VPS run `git fetch` / `git pull` non-interactively over SSH (`git@github.com:...`). Public key goes in GitHub **Deploy keys** (read-only); private key stays on the VPS (`~/.ssh/config`).

---

## One-Time Setup

### 1. Create the GitHub Actions → VPS Deploy Key (on the VPS as `deploy`)
```bash
ssh-keygen -t ed25519 -C "github-actions-deploy" -f ~/.ssh/github_actions_deploy -N ""
cat ~/.ssh/github_actions_deploy.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
```

Print the **private key** to paste into GitHub Secret `VPS_SSH_KEY`:
```bash
cat ~/.ssh/github_actions_deploy
```
*(Copy everything including `-----BEGIN OPENSSH PRIVATE KEY-----` and `-----END OPENSSH PRIVATE KEY-----`.)*

---

### 2. Create the VPS → GitHub Read-Only Pull Key (on the VPS as `deploy`)
Because the VPS repo pulls from GitHub over SSH (`git@github.com:...`), configure a dedicated read-only deploy key so non-interactive SSH pulls never fail with `Permission denied (publickey)`:

```bash
ssh-keygen -t ed25519 -C "vps-github-pull" -f ~/.ssh/github_pull_key -N ""

cat <<'EOF' >> ~/.ssh/config
Host github.com
  HostName github.com
  User git
  IdentityFile ~/.ssh/github_pull_key
  IdentitiesOnly yes
EOF
chmod 600 ~/.ssh/config

cat ~/.ssh/github_pull_key.pub
```

Add the printed `ssh-ed25519 ...` public key in GitHub:
1. Open **GitHub Repo → Settings → Deploy keys → Add deploy key**.
2. **Title:** `InterServer VPS Read-Only`
3. **Key:** paste the public key line from `cat ~/.ssh/github_pull_key.pub`.
4. Leave **Allow write access** unchecked, then click **Add key**.

Test SSH auth from the VPS (this also trusts `github.com` in `~/.ssh/known_hosts`):
```bash
ssh -o StrictHostKeyChecking=accept-new -T git@github.com
# Expected: Hi sumitdeyonline/RetailInventoryMCP! You've successfully authenticated...
```

---

### 3. Ensure Your VPS Working Tree Is Clean
Automated deploys run `git pull --ff-only origin master` so local edits never cause merge conflicts on production. Sync the VPS once cleanly (your `.env` file and `data/` directory remain untouched):

```bash
cd ~/RetailInventoryMCP/Sumit/RetailInventoryMCP
git fetch origin master
git reset --hard origin/master
git status
```

---

### 4. Add Repository Secrets in GitHub
Open **GitHub Repo → Settings → Secrets and variables → Actions → New repository secret** and add:

| Secret Name | Value |
|---|---|
| `VPS_HOST` | `162.35.48.236` |
| `VPS_USER` | `deploy` |
| `VPS_SSH_KEY` | Full contents of `~/.ssh/github_actions_deploy` (private key) |
| `VPS_APP_DIR` | `/home/deploy/RetailInventoryMCP/Sumit/RetailInventoryMCP` |
| `VPS_PORT` *(optional)* | `22` *(defaults to `22` if omitted)* |

---

### 5. Local Pre-Push Checks & Pushing from Repository Root (`C:\Work`)
Before pushing backend/guardrail changes, you can run the guardrail & session unit test suite locally:
```powershell
cd C:\Work\Sumit\RetailInventoryMCP
python -m unittest discover -s tests -v
```

Then commit and push from the **Git repository root** (`C:\Work`), where `.github/workflows/` lives:
```powershell
cd C:\Work
git add .github/workflows/deploy-retail-inventory.yml Sumit/RetailInventoryMCP/
git commit -m "Update app and CI/CD configuration"
git push origin master
```

---

## How It Works Going Forward
1. Edit code in `Sumit/RetailInventoryMCP/` on your local machine and run `git commit` + `git push origin master`.
2. GitHub Actions automatically runs:
   - **CI job (`Validate Backend & Build Frontend`):** Runs `python -m py_compile` on backend/MCP/data modules and verifies `npm ci && npm run build` in `frontend/`. If CI fails, the VPS is never touched.
   - **Deploy job (`Deploy to InterServer VPS`):** Protected by a concurrency lock (`deploy-retail-inventory`), SSHes into the VPS, pulls `master`, rebuilds changed Docker containers (`docker compose up -d --build --remove-orphans`), reloads Caddy (`exec -T`), prunes dangling images, checks backend readiness internally, and verifies `https://162.35.48.236/api/health` returns `"agent_ready": true`.
3. You can also trigger a manual deploy anytime from **GitHub → Actions → Deploy Retail Inventory AI to InterServer VPS → Run workflow**.

---

## Troubleshooting

- **`git@github.com: Permission denied (publickey)` (exit code 128):** Complete Step 2 above to configure `~/.ssh/github_pull_key` as a GitHub Deploy Key and run `ssh -o StrictHostKeyChecking=accept-new -T git@github.com`.
- **`fatal: Not possible to fast-forward, aborting` (exit code 128):** Local tracked files on the VPS diverged from `origin/master`. Run `git fetch origin master && git reset --hard origin/master` in `$VPS_APP_DIR` and re-run the failed job.
- **Workflow did not trigger on push:** Confirm your push modified a file matching `Sumit/RetailInventoryMCP/**` on branch `master`, and check **GitHub → Actions** (not **Settings**).
