"""Servicio auxiliar FastAPI de IA por voz — Práctica 5.3 (SCARLETTE VOZ · IA).

IMPORTANTE:
- Servicio completamente independiente de las 21 APIs existentes (puerto local 127.0.0.1:8001).
- No modifica las 21 APIs, no accede a MySQL directamente y NUNCA ejecuta movimientos.
- Reutiliza el Bearer Token real consultando el catálogo autorizado en el backend principal.
- Solo expone POST /voice/interpret y GET /voice/health (publicado por Nginx HTTPS).
"""

from __future__ import annotations

import asyncio
import os
import time
from collections import defaultdict, deque
from typing import Literal, Optional

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse

from providers import (
    InvalidProviderOutputError,
    ProviderConfigError,
    ProviderError,
    QuotaExceededError,
    VoiceAIProvider,
    create_provider_registry,
    normalize_mime_type,
)
from schemas import (
    CatalogCommand,
    MAX_DURATION_MS,
    MIN_DURATION_MS,
    ProviderStatus,
    VoiceHealthResponse,
    VoiceInterpretResponse,
    validate_proposal_against_catalog,
)

load_dotenv()

CORE_API_BASE_URL = os.getenv("CORE_API_BASE_URL", "http://127.0.0.1:8000").rstrip("/")
ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv(
        "ALLOWED_ORIGINS",
        "https://mf-estefania.github.io,http://127.0.0.1:5500,http://localhost:5500",
    ).split(",")
    if origin.strip()
]
MAX_AUDIO_BYTES = int(os.getenv("MAX_AUDIO_BYTES", str(2 * 1024 * 1024)))
MAX_AUDIO_DURATION_MS = int(os.getenv("MAX_AUDIO_DURATION_MS", "8000"))
AI_TIMEOUT_SECONDS = float(os.getenv("AI_TIMEOUT_SECONDS", "25"))
RATE_LIMIT_PER_MINUTE = int(os.getenv("RATE_LIMIT_PER_MINUTE", "20"))
MIN_SIMULATED_DURATION_MS = int(os.getenv("MIN_SIMULATED_DURATION_MS", str(MIN_DURATION_MS)))
MAX_SIMULATED_DURATION_MS = int(os.getenv("MAX_SIMULATED_DURATION_MS", str(MAX_DURATION_MS)))

ALLOWED_AUDIO_MIMES = frozenset(
    {
        "audio/webm",
        "audio/mp4",
        "audio/m4a",
        "audio/x-m4a",
        "audio/ogg",
        "audio/wav",
        "audio/x-wav",
        "audio/mpeg",
        "audio/mp3",
        "audio/aac",
    }
)


class SlidingWindowRateLimiter:
    """Limitador simple en memoria por clave (usuario/token o IP) sin persistencia en disco."""

    def __init__(self, max_requests: int, window_seconds: int = 60) -> None:
        self.max_requests = max(1, max_requests)
        self.window_seconds = window_seconds
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def check_and_record(self, key: str) -> None:
        now = time.monotonic()
        bucket = self._hits[key]
        cutoff = now - self.window_seconds
        while bucket and bucket[0] < cutoff:
            bucket.popleft()
        if len(bucket) >= self.max_requests:
            raise HTTPException(
                status_code=429,
                detail=(
                    f"Límite de {self.max_requests} solicitudes por minuto alcanzado. "
                    "Espera unos segundos antes de volver a grabar."
                ),
            )
        bucket.append(now)


rate_limiter = SlidingWindowRateLimiter(RATE_LIMIT_PER_MINUTE, window_seconds=60)
providers_registry: dict[str, VoiceAIProvider] = create_provider_registry()

app = FastAPI(
    title="SCARLETTE VOZ · Servicio Auxiliar de IA (Práctica 5.3)",
    description=(
        "Servicio auxiliar independiente que recibe audio o texto de prueba, consulta Gemini o Groq "
        "y devuelve una propuesta JSON estrictamente validada contra el catálogo real del vehículo. "
        "No pertenece a las 21 APIs ni ejecuta movimientos físicos o virtuales."
    ),
    version="1.0.0",
    docs_url="/voice/docs",
    redoc_url="/voice/redoc",
    openapi_url="/voice/openapi.json",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Accept"],
)


def _extract_bearer_token(authorization: Optional[str]) -> str:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(
            status_code=401,
            detail="Autenticación requerida: envía el encabezado Authorization: Bearer <token>.",
        )
    token = authorization[7:].strip()
    if len(token) < 10:
        raise HTTPException(status_code=401, detail="Token Bearer inválido o incompleto.")
    return token


async def fetch_authorized_catalog(vehicle_id: int, bearer_token: str) -> list[CatalogCommand]:
    """Valida el token del usuario y obtiene el catálogo real del vehículo desde las 21 APIs."""
    url = f"{CORE_API_BASE_URL}/vehiculos/{vehicle_id}/comandos"
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(
                url,
                headers={"Authorization": f"Bearer {bearer_token}", "Accept": "application/json"},
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(
            status_code=504,
            detail="Tiempo de espera agotado al validar el catálogo en el backend principal.",
        ) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"No se pudo contactar el backend principal para validar catálogo: {exc}",
        ) from exc

    if resp.status_code in (401, 403, 404):
        try:
            detail = resp.json().get("detail")
        except Exception:
            detail = None
        raise HTTPException(
            status_code=resp.status_code,
            detail=detail or f"Acceso denegado o vehículo #{vehicle_id} no autorizado.",
        )

    if resp.status_code != 200:
        raise HTTPException(
            status_code=502,
            detail=f"El backend principal respondió HTTP {resp.status_code} al consultar el catálogo.",
        )

    try:
        raw_items = resp.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=502,
            detail="Respuesta JSON inválida del backend principal al consultar el catálogo.",
        ) from exc

    if not isinstance(raw_items, list):
        raise HTTPException(status_code=502, detail="Formato inesperado del catálogo de comandos.")

    catalog: list[CatalogCommand] = []
    for item in raw_items:
        try:
            cmd = CatalogCommand.model_validate(item)
            if cmd.activo:
                catalog.append(cmd)
        except Exception:
            continue

    if not catalog:
        raise HTTPException(
            status_code=409,
            detail=f"El vehículo #{vehicle_id} no tiene comandos activos en el catálogo real.",
        )
    return catalog


@app.get("/docs", include_in_schema=False)
async def redirect_docs() -> RedirectResponse:
    """Permite abrir /docs en desarrollo local (127.0.0.1:8001/docs) y /voice/docs en HTTPS."""
    return RedirectResponse(url="/voice/docs")


@app.get("/voice/health", response_model=VoiceHealthResponse, tags=["Diagnóstico"])
async def voice_health() -> VoiceHealthResponse:
    """Diagnóstico real del servicio auxiliar de IA sin exponer claves ni secretos."""
    core_ok = False
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            r = await client.get(f"{CORE_API_BASE_URL}/sistema/salud")
            core_ok = r.status_code == 200
    except Exception:
        core_ok = False

    provider_statuses: dict[str, ProviderStatus] = {}
    any_provider = False
    for name, prov in providers_registry.items():
        configured = prov.is_configured()
        if configured:
            any_provider = True
        provider_statuses[name] = ProviderStatus(
            disponible=configured,
            modelo=prov.model_name,
            detalle="Configurado en .env (plan gratuito)" if configured else "Sin API Key en .env",
        )

    return VoiceHealthResponse(
        status="disponible" if any_provider else "degradado",
        providers=provider_statuses,
        core_api_status="disponible" if core_ok else "no_disponible",
        max_audio_bytes=MAX_AUDIO_BYTES,
        max_audio_duration_ms=MAX_AUDIO_DURATION_MS,
        duration_range_ms=[MIN_SIMULATED_DURATION_MS, MAX_SIMULATED_DURATION_MS],
    )


@app.post("/voice/interpret", response_model=VoiceInterpretResponse, tags=["Interpretación IA"])
async def interpret_voice(
    request: Request,
    provider: Literal["gemini", "groq"] = Form("gemini"),
    vehicle_id: int = Form(1, ge=1),
    duration_ms: Optional[int] = Form(default=None),
    audio: Optional[UploadFile] = File(default=None),
    text: Optional[str] = Form(default=None),
    authorization: Optional[str] = Header(default=None),
) -> VoiceInterpretResponse:
    """Interpreta un audio (máx. 2 MB / 8 s) o texto de prueba y devuelve una propuesta JSON validada.

    Reglas:
    - Requiere Bearer Token real de las 21 APIs.
    - Valida el catálogo real del vehículo antes de invocar a la IA.
    - Nunca ejecuta movimientos ni almacena archivos de audio en disco.
    """
    token = _extract_bearer_token(authorization)
    client_ip = request.client.host if request.client else "unknown"
    rate_key = f"{client_ip}:{token[-12:]}"
    rate_limiter.check_and_record(rate_key)

    selected_provider = providers_registry.get(provider)
    if selected_provider is None:
        raise HTTPException(status_code=400, detail=f"Proveedor IA no soportado: {provider}")
    if not selected_provider.is_configured():
        raise HTTPException(
            status_code=503,
            detail=(
                f"El proveedor '{provider}' no tiene API Key configurada en el servidor auxiliar. "
                "Configura backend/.env o cambia de proveedor."
            ),
        )

    has_audio = audio is not None
    clean_text = (text or "").strip()
    if not has_audio and not clean_text:
        raise HTTPException(
            status_code=400,
            detail="Debes enviar un archivo de audio o un texto de prueba para interpretar.",
        )

    # Validar autenticación real y obtener catálogo activo desde las 21 APIs
    catalog = await fetch_authorized_catalog(vehicle_id, token)

    started = time.perf_counter()
    input_mode: Literal["audio", "texto"] = "audio"

    if has_audio and audio is not None:
        if duration_ms is not None and (duration_ms <= 0 or duration_ms > MAX_AUDIO_DURATION_MS + 500):
            raise HTTPException(
                status_code=400,
                detail=f"Duración de audio fuera de límite permitido (máximo {MAX_AUDIO_DURATION_MS} ms).",
            )

        clean_mime = normalize_mime_type(audio.content_type)
        if clean_mime not in ALLOWED_AUDIO_MIMES:
            raise HTTPException(
                status_code=415,
                detail=f"Tipo MIME de audio no permitido: '{clean_mime}'.",
            )

        # Leer solo hasta MAX_AUDIO_BYTES + 1 para evitar consumo excesivo de RAM
        audio_bytes = await audio.read(MAX_AUDIO_BYTES + 1)
        await audio.close()

        if not audio_bytes:
            raise HTTPException(status_code=400, detail="El archivo de audio está vacío.")
        if len(audio_bytes) > MAX_AUDIO_BYTES:
            raise HTTPException(
                status_code=413,
                detail=f"El archivo de audio supera el límite máximo permitido de {MAX_AUDIO_BYTES // (1024 * 1024)} MB.",
            )

        try:
            raw_proposal = await asyncio.wait_for(
                asyncio.to_thread(
                    selected_provider.interpret_audio,
                    audio_bytes,
                    clean_mime,
                    catalog,
                    min_duration_ms=MIN_SIMULATED_DURATION_MS,
                    max_duration_ms=MAX_SIMULATED_DURATION_MS,
                ),
                timeout=AI_TIMEOUT_SECONDS,
            )
        except asyncio.TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=f"Tiempo de espera agotado ({int(AI_TIMEOUT_SECONDS)} s) al consultar {provider}.",
            ) from exc
        except QuotaExceededError as exc:
            raise HTTPException(status_code=429, detail=str(exc)) from exc
        except ProviderConfigError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except InvalidProviderOutputError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        except ProviderError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
    else:
        input_mode = "texto"
        if len(clean_text) > 300:
            raise HTTPException(
                status_code=400,
                detail="El texto de prueba excede el máximo de 300 caracteres.",
            )
        try:
            raw_proposal = await asyncio.wait_for(
                asyncio.to_thread(
                    selected_provider.interpret_text,
                    clean_text,
                    catalog,
                    min_duration_ms=MIN_SIMULATED_DURATION_MS,
                    max_duration_ms=MAX_SIMULATED_DURATION_MS,
                ),
                timeout=AI_TIMEOUT_SECONDS,
            )
        except asyncio.TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=f"Tiempo de espera agotado ({int(AI_TIMEOUT_SECONDS)} s) al consultar {provider}.",
            ) from exc
        except QuotaExceededError as exc:
            raise HTTPException(status_code=429, detail=str(exc)) from exc
        except ProviderConfigError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except InvalidProviderOutputError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        except ProviderError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    latency_ms = int((time.perf_counter() - started) * 1000)

    # Validación independiente con Pydantic y reglas de seguridad antes de responder
    return validate_proposal_against_catalog(
        raw_proposal,
        catalog,
        provider=selected_provider.name,
        model=selected_provider.model_name,
        latency_ms=latency_ms,
        input_mode=input_mode,
        min_duration_ms=MIN_SIMULATED_DURATION_MS,
        max_duration_ms=MAX_SIMULATED_DURATION_MS,
    )
