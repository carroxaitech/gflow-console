# gflow-console image: multi-arch neutral (no architecture assumptions).
# Includes the real Chrome + gflow-cli so management commands that have
# no MCP tool run locally against the shared profile volume.
FROM python:3.14-slim

ENV PYTHONUNBUFFERED=1 \
    GFLOW_CLI_UPDATE_CHECK=false \
    GFLOW_CLI_HOME=/data/gflow \
    FRONTEND_DIR=/app/frontend

RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb xauth ca-certificates curl gnupg \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
      | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
 && rm -rf /var/lib/apt/lists/*

ARG GFLOW_VERSION=0.122.0
RUN pip install --no-cache-dir \
      "gflow-cli[chain,tts]==${GFLOW_VERSION}" \
      "fastapi>=0.115" "uvicorn[standard]>=0.30" "httpx>=0.27" \
      "python-multipart>=0.0.12" "websockets>=12" "pydantic>=2"

WORKDIR /app
COPY backend/ /app/backend/
COPY frontend/ /app/frontend/
COPY deploy/ /app/deploy/

EXPOSE 8010
CMD ["uvicorn", "gflow_console.main:app", "--app-dir", "/app/backend", "--host", "0.0.0.0", "--port", "8010"]
