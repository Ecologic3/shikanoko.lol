FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY server/requirements.txt server/requirements.txt
RUN pip install -r server/requirements.txt

COPY public public
COPY admin admin
COPY pages pages
COPY server server

ENV DATA_DIR=/data
RUN mkdir -p /data && chown 65534:65534 /data
USER 65534:65534
VOLUME /data
EXPOSE 8000

# One worker keeps the in-memory rate limits in one place; threads handle concurrency.
# No access log: visits are recorded in the database under the retention rules of the privacy policy.
# The worker heartbeat goes to /tmp, the only writable place besides /data.
CMD ["gunicorn", "--workers", "1", "--threads", "8", "--timeout", "30", "--worker-tmp-dir", "/tmp", "--no-control-socket", "--bind", "0.0.0.0:8000", "server.app:app"]
