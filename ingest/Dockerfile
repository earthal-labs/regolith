# Regolith ingest task: Portolan CLI plus the small worker that runs one Add Data job (see docs/add-data.md).
# Built and published by .github/workflows/ingest-image.yml (ghcr.io/earthal-labs/regolith-ingest), so deploys need no Docker.
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HOME=/home/ingest

RUN useradd --create-home --home-dir /home/ingest --uid 10001 ingest

COPY requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt && rm /tmp/requirements.txt

USER ingest
# DuckDB downloads its spatial and httpfs extensions on first use. Fetch them now, so a job never depends on
# extensions.duckdb.org being reachable and every run uses the same build.
RUN python -c "import duckdb; c = duckdb.connect(); c.execute('INSTALL spatial'); c.execute('INSTALL httpfs')"

WORKDIR /home/ingest
COPY --chown=ingest regolith_ingest ./regolith_ingest
CMD ["python", "-m", "regolith_ingest"]
