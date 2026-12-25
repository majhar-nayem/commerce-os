# syntax=docker/dockerfile:1
# Build from the repository root, which holds the generated contracts:
#   docker build -f services/analytics/Dockerfile -t commerceos/analytics .
FROM ghcr.io/astral-sh/uv:0.9.30-python3.13-bookworm-slim AS build
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /src/services/analytics
COPY contracts/gen/py /src/contracts/gen/py
COPY services/analytics/pyproject.toml services/analytics/uv.lock ./
# The dependencies first, so a change of the service's own code does not install them again.
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked --no-dev --no-editable --no-install-project
COPY services/analytics/src src
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked --no-dev --no-editable

FROM python:3.13-slim-bookworm
COPY --from=build /app/.venv /app/.venv
RUN useradd --system --uid 65532 --no-create-home nonroot
USER 65532:65532
WORKDIR /app
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
EXPOSE 8080
CMD ["python", "-m", "commerceos_analytics"]
