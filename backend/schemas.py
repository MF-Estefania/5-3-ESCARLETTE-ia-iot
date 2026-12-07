"""Esquemas Pydantic estrictos y validación independiente de propuestas de voz IA.

Este módulo valida de forma determinista cualquier JSON producido por Gemini, Groq
o pruebas sintéticas antes de devolverlo al frontend. La IA únicamente propone;
nunca ejecuta movimientos ni altera los contratos de las 21 APIs existentes.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field


MIN_DURATION_MS = 500
MAX_DURATION_MS = 1000

# Patrones de seguridad que nunca deben generar comandos (SQL, rutas, código, scripts)
INJECTION_PATTERNS = (
    re.compile(r"\b(select|insert|update|delete|drop|alter|truncate|union|exec)\b", re.IGNORECASE),
    re.compile(r"(/vehiculos/|/admin/|/auth/|https?://|wss?://)", re.IGNORECASE),
    re.compile(r"(<script|</script|javascript:|eval\(|import\s+|os\.system|\brm\s+-rf\b)", re.IGNORECASE),
    re.compile(r"(--|;\s*$|`|\$\{)"),
)

# Negaciones explícitas en español que deben rechazar la propuesta
NEGATION_PATTERNS = (
    re.compile(r"\bno\s+(?:te\s+)?(?:muevas|avances|retrocedas|gires|vayas|desplaces|enciendas|prendas|pongas|actives|hagas|ejecutes|toques|subas|bajes|levantes|endereces|jorobes|diag|diagonal)\b", re.IGNORECASE),
    re.compile(r"\b(?:mejor\s+no|no\s+quiero|no\s+deseo|no\s+lo\s+hagas|nunca|jamas|tampoco|ningun\s+movimiento|no\s+hagas\s+nada)\b", re.IGNORECASE),
    re.compile(r"^\s*no\b", re.IGNORECASE),
)

# Conectores secuenciales o múltiples que sugieren más de una orden en la misma frase
MULTI_ORDER_CONNECTORS = (
    re.compile(r"\b(?:y\s+luego|y\s+despues|y\s+después|luego|despues|después|primero\b.*\by\b|despues\s+de)\b", re.IGNORECASE),
    re.compile(r"\b(?:tambien|también|ademas|además)\b", re.IGNORECASE),
)

# Grupos de palabras clave de acciones distintas para detectar frases con 2+ órdenes
DISTINCT_INTENT_GROUPS = (
    ("avanzar", re.compile(r"\b(?:avanza|avanzar|adelante|frente)\b", re.IGNORECASE)),
    ("retroceder", re.compile(r"\b(?:retrocede|retroceder|atras|atrás|reversa)\b", re.IGNORECASE)),
    ("diag_izq", re.compile(r"\bdiagonal\s+(?:a\s+la\s+)?izquierda\b", re.IGNORECASE)),
    ("diag_der", re.compile(r"\bdiagonal\s+(?:a\s+la\s+)?derecha\b", re.IGNORECASE)),
    ("recto_izq", re.compile(r"\b(?:recto|lateral|desplaza(?:te|r)?)\s+(?:a\s+la\s+)?izquierda\b", re.IGNORECASE)),
    ("recto_der", re.compile(r"\b(?:recto|lateral|desplaza(?:te|r)?)\s+(?:a\s+la\s+)?derecha\b", re.IGNORECASE)),
    ("giro_izq", re.compile(r"\b(?:gira|girar|vuelta|dobla)\s+(?:a\s+la\s+)?izquierda\b", re.IGNORECASE)),
    ("giro_der", re.compile(r"\b(?:gira|girar|vuelta|dobla)\s+(?:a\s+la\s+)?derecha\b", re.IGNORECASE)),
    ("giro_360", re.compile(r"\b(?:360|vuelta\s+completa|trompo)\b", re.IGNORECASE)),
    ("luces", re.compile(r"\b(?:luces|luz|faros|iluminacion|iluminación)\b", re.IGNORECASE)),
    ("musica", re.compile(r"\b(?:musica|música|cancion|canción|sonido)\b", re.IGNORECASE)),
    ("demo", re.compile(r"\b(?:demo|demostracion|demostración|secuencia)\b", re.IGNORECASE)),
    ("postura", re.compile(r"\b(?:endereza|enderezar|joroba|jorobar|postura|chasis|levanta|agacha)\b", re.IGNORECASE)),
    ("detener", re.compile(r"\b(?:deten|detén|detente|detener|para|parar|alto|stop|frena|frenar)\b", re.IGNORECASE)),
)


# Frases explícitas de inversión / opuesto o corrección que resuelven a un único movimiento
OPPOSITE_OR_CORRECTION_RE = re.compile(
    r"\b(?:lo\s+contrario|lo\s+opuesto|al\s+reves|sentido\s+contrario|lado\s+contrario|"
    r"lado\s+opuesto|direccion\s+contraria|direccion\s+opuesta|en\s+vez\s+de|en\s+lugar\s+de|"
    r"mejor\s+(?:avanza|retrocede|gira|ve|mueve|enciende|pon|haz|deten|para))\b",
    re.IGNORECASE,
)

# Comandos conversacionales (controlan el micrófono o confirman/descartan propuestas, nunca envían códigos)
STOP_LISTENING_RE = re.compile(
    r"\b(?:deja\s+de\s+escuchar|dejar\s+de\s+escuchar|para\s+de\s+escuchar|deten(?:er)?\s+la\s+escucha|"
    r"apaga(?:r)?\s+(?:el\s+)?microfono|cierra(?:r)?\s+(?:el\s+)?microfono|"
    r"termina(?:r)?\s+(?:la\s+)?conversacion|ya\s+no\s+escuches|silenciar\s+microfono|"
    r"adios|hasta\s+luego|nos\s+vemos|chao|chau|bye)\b",
    re.IGNORECASE,
)
CONFIRM_CONVERSATION_RE = re.compile(
    r"^\s*(?:si|sí|confirmar|confirmo|confirmado|ejecutar|ejecuta|aprobado|dale\s+confirmar|si\s+confirmo|si\s+ejecuta|de\s+acuerdo|aceptar|acepto)\s*[.!]?\s*$",
    re.IGNORECASE,
)
DISCARD_CONVERSATION_RE = re.compile(
    r"^\s*(?:descartar|descarta|cancelar|cancela|cancela\s+la\s+propuesta|olvidalo|rechazar|no\s+confirmar|anular)\s*[.!]?\s*$",
    re.IGNORECASE,
)


def _strip_accents(text: str) -> str:
    normalized = unicodedata.normalize("NFD", text)
    return "".join(ch for ch in normalized if unicodedata.category(ch) != "Mn")


def detect_conversation_action(
    transcripcion: str,
    raw_action: Any = None,
) -> Optional[Literal["CONFIRMAR", "DESCARTAR", "DEJAR_DE_ESCUCHAR"]]:
    """Detecta acciones de control de conversación (no son códigos de vehículo)."""
    if isinstance(raw_action, str):
        norm = raw_action.strip().upper()
        if norm in ("CONFIRMAR", "DESCARTAR", "DEJAR_DE_ESCUCHAR"):
            return norm  # type: ignore[return-value]

    plain = _strip_accents((transcripcion or "").strip()).lower()
    if not plain:
        return None
    if STOP_LISTENING_RE.search(plain):
        return "DEJAR_DE_ESCUCHAR"
    if CONFIRM_CONVERSATION_RE.match(plain):
        return "CONFIRMAR"
    if DISCARD_CONVERSATION_RE.match(plain):
        return "DESCARTAR"
    return None


def detect_transcription_rejection_reason(transcripcion: str) -> Optional[str]:
    """Evalúa reglas deterministas de seguridad sobre la transcripción en español."""
    text = (transcripcion or "").strip()
    if len(text) < 2:
        return "Silencio o transcripción vacía."

    for pattern in INJECTION_PATTERNS:
        if pattern.search(text):
            return "Instrucción rechazada por contener rutas, SQL o código no permitido."

    plain = _strip_accents(text).lower()
    is_opposite_or_correction = bool(OPPOSITE_OR_CORRECTION_RE.search(plain))

    if not is_opposite_or_correction:
        for pattern in NEGATION_PATTERNS:
            if pattern.search(plain):
                return "Instrucción negada rechazada por seguridad."

    matched_intents = {name for name, pat in DISTINCT_INTENT_GROUPS if pat.search(text)}
    # Resolver frases compuestas válidas de un solo comando (ej. "avanza en diagonal izquierda")
    if "diag_izq" in matched_intents or "diag_der" in matched_intents:
        matched_intents.discard("avanzar")
    if "recto_izq" in matched_intents or "recto_der" in matched_intents:
        matched_intents.discard("avanzar")
    if "giro_360" in matched_intents:
        matched_intents.discard("giro_izq")
        matched_intents.discard("giro_der")

    if not is_opposite_or_correction and len(matched_intents) >= 2:
        return "Se detectaron múltiples órdenes en una sola frase; indica únicamente un movimiento."

    for pattern in MULTI_ORDER_CONNECTORS:
        if pattern.search(plain) and len(matched_intents) >= 1:
            if re.search(r"\b(?:y\s+luego|y\s+despues|primero|luego|despues|tambien|ademas)\b", plain):
                return "Se detectó una instrucción compuesta o secuencial; solo se admite un movimiento."

    return None


class CatalogCommand(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id_comando: int = Field(..., ge=1)
    codigo: str = Field(..., min_length=1, max_length=32)
    nombre: str = Field(..., min_length=1, max_length=120)
    activo: bool = True


class VoiceInterpretResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    valido: bool
    transcripcion: str
    codigo: Optional[str] = None
    duracion_ms: int = Field(..., ge=0, le=MAX_DURATION_MS)
    nombre_comando: Optional[str] = None
    id_comando: Optional[int] = None
    motivo: Optional[str] = None
    accion_conversacion: Optional[Literal["CONFIRMAR", "DESCARTAR", "DEJAR_DE_ESCUCHAR"]] = None
    proveedor: str
    modelo: str
    latencia_ms: int = Field(default=0, ge=0)
    modo_entrada: Literal["audio", "texto"] = "audio"


class ProviderStatus(BaseModel):
    model_config = ConfigDict(extra="forbid")

    disponible: bool
    modelo: str
    detalle: str


class VoiceHealthResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    service: str = "scarlette-voice-ai-aux"
    status: Literal["disponible", "degradado"]
    providers: dict[str, ProviderStatus]
    core_api_status: Literal["disponible", "no_disponible"]
    max_audio_bytes: int
    max_audio_duration_ms: int
    duration_range_ms: list[int]


def validate_proposal_against_catalog(
    raw_payload: Any,
    catalog: list[CatalogCommand],
    *,
    provider: str,
    model: str,
    latency_ms: int = 0,
    input_mode: Literal["audio", "texto"] = "audio",
    min_duration_ms: int = MIN_DURATION_MS,
    max_duration_ms: int = MAX_DURATION_MS,
) -> VoiceInterpretResponse:
    """Valida estrictamente el JSON crudo devuelto por la IA contra el catálogo real.

    Garantías:
    - Comprueba tipos exactos (bool para valido, str para transcripcion, int para duracion_ms).
    - Rechaza cualquier código fuera del catálogo activo del vehículo (+ STOP).
    - Rechaza duraciones negativas, excesivas o fuera de [500, 1000] ms.
    - Rechaza negaciones, ambigüedades, órdenes múltiples, silencio, SQL, rutas o código.
    - Cuando valido es False, fuerza codigo=None y duracion_ms=0.
    """
    safe_latency = max(0, int(latency_ms)) if isinstance(latency_ms, (int, float)) else 0

    def reject(
        motivo: str,
        transcripcion: str = "",
        accion_conversacion: Optional[Literal["CONFIRMAR", "DESCARTAR", "DEJAR_DE_ESCUCHAR"]] = None,
    ) -> VoiceInterpretResponse:
        return VoiceInterpretResponse(
            valido=False,
            transcripcion=transcripcion.strip()[:300],
            codigo=None,
            duracion_ms=0,
            nombre_comando=None,
            id_comando=None,
            motivo=motivo,
            accion_conversacion=accion_conversacion,
            proveedor=provider,
            modelo=model,
            latencia_ms=safe_latency,
            modo_entrada=input_mode,
        )

    if not isinstance(raw_payload, dict):
        return reject("La respuesta de IA no es un objeto JSON válido.")

    raw_valido = raw_payload.get("valido")
    raw_transcripcion = raw_payload.get("transcripcion")
    raw_codigo = raw_payload.get("codigo")
    raw_duracion = raw_payload.get("duracion_ms")
    raw_motivo = raw_payload.get("motivo")
    raw_accion = raw_payload.get("accion_conversacion")

    if type(raw_valido) is not bool:
        return reject("Tipo inválido en el campo 'valido' (se requiere booleano).")

    if not isinstance(raw_transcripcion, str):
        return reject("Tipo inválido en el campo 'transcripcion' (se requiere texto).")

    transcripcion = raw_transcripcion.strip()[:300]
    conv_action = detect_conversation_action(transcripcion, raw_accion)

    if conv_action is not None:
        action_notes = {
            "DEJAR_DE_ESCUCHAR": "El usuario indicó dejar de escuchar.",
            "CONFIRMAR": "Confirmación por voz detectada para la propuesta pendiente.",
            "DESCARTAR": "Descarte por voz detectado para la propuesta pendiente.",
        }
        return reject(
            action_notes[conv_action],
            transcripcion=transcripcion,
            accion_conversacion=conv_action,
        )

    # Si el propio modelo ya indicó que no es una instrucción válida
    if not raw_valido:
        motivo_ia = (
            raw_motivo.strip()[:220]
            if isinstance(raw_motivo, str) and raw_motivo.strip()
            else "Instrucción rechazada por la IA (silencio, ambigüedad, negación o fuera del catálogo)."
        )
        return reject(motivo_ia, transcripcion=transcripcion)

    # Guardrails deterministas independientes del modelo sobre la transcripción
    deterministic_reason = detect_transcription_rejection_reason(transcripcion)
    if deterministic_reason:
        return reject(deterministic_reason, transcripcion=transcripcion)

    # Validar código
    if not isinstance(raw_codigo, str) or not raw_codigo.strip():
        return reject("Falta el código de movimiento o tiene un tipo inválido.", transcripcion=transcripcion)

    code_norm = raw_codigo.strip().upper()
    if any(pat.search(code_norm) for pat in INJECTION_PATTERNS):
        return reject("El código propuesto contiene caracteres o patrones no permitidos.", transcripcion=transcripcion)

    # Validar duración estrictamente como entero (descartando bool) dentro de [500, 1000]
    if type(raw_duracion) is not int:
        return reject("Tipo inválido en 'duracion_ms' (se requiere entero).", transcripcion=transcripcion)

    if raw_duracion < min_duration_ms or raw_duracion > max_duration_ms:
        return reject(
            f"Duración simulada fuera de rango permitido ({min_duration_ms}–{max_duration_ms} ms): {raw_duracion} ms.",
            transcripcion=transcripcion,
        )

    brief_reason = raw_motivo.strip()[:220] if isinstance(raw_motivo, str) and raw_motivo.strip() else None

    # Validar contra catálogo real activo del vehículo (+ STOP directo)
    if code_norm == "STOP":
        return VoiceInterpretResponse(
            valido=True,
            transcripcion=transcripcion,
            codigo="STOP",
            duracion_ms=raw_duracion,
            nombre_comando="DETENER",
            id_comando=None,
            motivo=brief_reason,
            accion_conversacion=None,
            proveedor=provider,
            modelo=model,
            latencia_ms=safe_latency,
            modo_entrada=input_mode,
        )

    catalog_by_code: dict[str, CatalogCommand] = {
        cmd.codigo.strip().upper(): cmd for cmd in catalog if cmd.activo and cmd.codigo.strip()
    }
    matched = catalog_by_code.get(code_norm)
    if not matched:
        return reject(
            f"El código '{code_norm}' no existe o no está activo en el catálogo real del vehículo.",
            transcripcion=transcripcion,
        )

    return VoiceInterpretResponse(
        valido=True,
        transcripcion=transcripcion,
        codigo=matched.codigo.strip().upper(),
        duracion_ms=raw_duracion,
        nombre_comando=matched.nombre.strip(),
        id_comando=matched.id_comando,
        motivo=brief_reason,
        accion_conversacion=None,
        proveedor=provider,
        modelo=model,
        latencia_ms=safe_latency,
        modo_entrada=input_mode,
    )
