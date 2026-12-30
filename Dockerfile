FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=10000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data

WORKDIR /app

RUN useradd -m -u 1000 appuser

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY server.py /app/server.py
COPY static /app/static
COPY firmwares /app/firmwares
COPY LICENSE /app/LICENSE

RUN mkdir -p /app/data/jobs && chown -R appuser:appuser /app

USER appuser

EXPOSE 10000

CMD ["sh", "-c", "exec uvicorn server:app --host ${HOST:-0.0.0.0} --port ${PORT:-10000} --proxy-headers --forwarded-allow-ips='*'"]
