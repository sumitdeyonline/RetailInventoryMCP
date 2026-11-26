FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# Install Python dependencies first for better layer caching
COPY backend/requirements.txt ./backend/requirements.txt
RUN pip install --upgrade pip && \
    pip install -r backend/requirements.txt

# Copy application code and initial data assets
COPY backend/ ./backend/
COPY mcp_server/ ./mcp_server/
COPY data/ ./data/

# Normalize line endings on entrypoint script (safe when built from Windows checkouts)
RUN sed -i 's/\r$//' /app/backend/entrypoint.sh && \
    chmod +x /app/backend/entrypoint.sh && \
    groupadd --gid 1000 appuser && \
    useradd --uid 1000 --gid 1000 --create-home --shell /bin/sh appuser && \
    chown -R appuser:appuser /app

USER appuser

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
    CMD python -c "import urllib.request, json, sys; r = json.loads(urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=3).read()); sys.exit(0 if r.get('agent_ready') else 1)"

ENTRYPOINT ["/app/backend/entrypoint.sh"]
