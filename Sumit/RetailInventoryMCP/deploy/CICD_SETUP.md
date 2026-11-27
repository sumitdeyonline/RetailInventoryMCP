# Automated Deployment Setup (GitHub Actions -> InterServer VPS)

The GitHub Actions workflow at `../../.github/workflows/deploy-retail-inventory.yml` automatically validates and deploys any push to `master` that touches `Sumit/RetailInventoryMCP/**`.

---

## One-Time Setup

### 1. Generate a Dedicated SSH Deploy Key on Your InterServer VPS
SSH into your VPS as `deploy` and create a passphrase-less Ed25519 key dedicated to GitHub Actions:

```bash
ssh-keygen -t ed25519 -C "github-actions-deploy" -f ~/.ssh/github_actions_deploy -N ""
cat ~/.ssh/github_actions_deploy.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
```

Print the **private key** so you can copy it into GitHub Secrets:
```bash
cat ~/.ssh/github_actions_deploy
```
*(Copy everything including `-----BEGIN OPENSSH PRIVATE KEY-----` and `-----END OPENSSH PRIVATE KEY-----`.)*

---

### 2. Ensure Your VPS Working Tree Is Clean
Automated deploys use `git pull --ff-only origin master` so local conflicts never silently break production. Verify once on the VPS:

```bash
cd ~/RetailInventoryMCP/Sumit/RetailInventoryMCP
git status
```
If you have leftover untracked backup files or edits (e.g. `deploy/Caddyfile`), commit or clean them so `git pull --ff-only origin master` succeeds cleanly. (`.env` and `data/` are untouched by Git pulls.)

---

### 3. Add Repository Secrets in GitHub
Open **GitHub Repo → Settings → Secrets and variables → Actions → New repository secret** and add:

| Secret Name | Value |
|---|---|
| `VPS_HOST` | `162.35.48.236` |
| `VPS_USER` | `deploy` |
| `VPS_SSH_KEY` | Full contents of `~/.ssh/github_actions_deploy` (private key) |
| `VPS_APP_DIR` | `/home/deploy/RetailInventoryMCP/Sumit/RetailInventoryMCP` |
| `VPS_PORT` *(optional)* | `22` *(defaults to `22` if omitted)* |

---

### 4. Push the Workflow File to GitHub
From your Windows machine (`C:\Work`):
```powershell
cd C:\Work
git add .github/workflows/deploy-retail-inventory.yml Sumit/RetailInventoryMCP/deploy/CICD_SETUP.md
git commit -m "Add GitHub Actions CI/CD workflow for InterServer VPS"
git push origin master
```

---

## How It Works Going Forward
1. Edit code in `Sumit/RetailInventoryMCP/` and run `git commit` + `git push origin master`.
2. GitHub Actions automatically runs:
   - **CI job:** Python syntax check + Vite production build (`npm ci && npm run build`).
   - **Deploy job:** SSHes into `deploy@162.35.48.236`, pulls `master`, runs `docker compose up -d --build --remove-orphans`, reloads Caddy, prunes old images, and verifies `https://162.35.48.236/api/health` returns `"agent_ready": true`.
3. You can also trigger a manual deploy anytime from **GitHub → Actions → Deploy Retail Inventory AI to InterServer VPS → Run workflow**.
