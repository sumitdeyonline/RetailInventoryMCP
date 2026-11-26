#!/bin/sh
set -eu

# Auto-initialize SQLite database if not yet present in mounted /app/data
if [ ! -f /app/data/inventory.db ]; then
    echo "Initializing SQLite database at /app/data/inventory.db..."
    python /app/data/init_db.py
fi

# Auto-initialize RAG vector store if missing and OPENAI_API_KEY is available
if [ ! -f /app/data/vector_store.json ] && [ -n "${OPENAI_API_KEY:-}" ]; then
    echo "Initializing RAG vector store at /app/data/vector_store.json..."
    python /app/data/init_rag.py
fi

# Single Uvicorn worker is intentional: FastAPI spawns one MCP stdio subprocess
# backed by local SQLite + in-memory vector store.
exec uvicorn backend.main:app --host 0.0.0.0 --port 8000 --workers 1
