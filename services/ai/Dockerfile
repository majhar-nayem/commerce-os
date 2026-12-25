# syntax=docker/dockerfile:1
# Build from the repository root, which holds the generated contracts:
#   docker build -f services/ai/Dockerfile -t commerceos/ai .
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim AS build
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/app
WORKDIR /src/services/ai
COPY contracts/gen/py /src/contracts/gen/py
COPY services/ai/pyproject.toml services/ai/uv.lock ./
# The dependencies first: they change less often than the code.
RUN --mount=type=cache,id=uv,target=/root/.cache/uv uv sync --locked --no-dev --no-install-project --no-editable
COPY services/ai/src src
RUN --mount=type=cache,id=uv,target=/root/.cache/uv uv sync --locked --no-dev --no-editable

FROM python:3.12-slim-bookworm
RUN useradd --system --uid 65532 --no-create-home nonroot
COPY --from=build /app /app
USER 65532:65532
EXPOSE 8080
ENV PATH=/app/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-m", "ai_service.main"]
