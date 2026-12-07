"""Adaptadores de proveedores de IA gratuitos (Gemini y Groq) para Práctica 5.3.

Aplica OCP y DIP mediante la interfaz abstracta VoiceAIProvider:
- GeminiVoiceProvider: SDK oficial `google-genai` (audio multimodal directo -> JSON).
- GroqVoiceProvider: SDK oficial `groq` (Whisper STT -> Chat Completions JSON).

Ningún adaptador almacena audio en disco ni ejecuta movimientos en el vehículo.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from abc import ABC, abstractmethod
from typing import Any

from schemas import CatalogCommand, MAX_DURATION_MS, MIN_DURATION_MS


# Ejemplos en español para ayudar a los modelos con los códigos reales de Terreneitor
SPANISH_HINTS_BY_CODE: dict[str, str] = {
    "B": "avanza, adelante, muévete hacia adelante, ve al frente",
    "C": "retrocede, atrás, reversa, muévete hacia atrás",
    "D": "diagonal izquierda, avanza en diagonal a la izquierda",
    "E": "luces, enciende luces, apaga luces, control de luces, faros",
    "F": "diagonal derecha, avanza en diagonal a la derecha",
    "G": "recto izquierda, desplázate lateralmente a la izquierda, muévete recto a la izquierda",
    "H": "enderezar, jorobar, cambia postura, levanta el chasis, agacha el chasis",
    "I": "recto derecha, desplázate lateralmente a la derecha, muévete recto a la derecha",
    "J": "demo, ejecuta demostración, inicia demo",
    "K": "música, pon música, reproduce sonido, activa música",
    "L": "giro 360, da una vuelta completa, gira 360 grados, trompo",
    "M": "gira a la izquierda, vuelta a la izquierda, dobla a la izquierda",
    "N": "gira a la derecha, vuelta a la derecha, dobla a la derecha",
}

MIME_TO_EXTENSION: dict[str, str] = {
    "audio/webm": ".webm",
    "audio/mp4": ".m4a",
    "audio/m4a": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/aac": ".aac",
}


class ProviderError(Exception):
    """Error base de proveedor de IA."""


class ProviderConfigError(ProviderError):
    """Proveedor sin clave o modelo configurado en .env."""


class QuotaExceededError(ProviderError):
    """Cuota gratuita agotada (HTTP 429) sin activar pagos."""


class ProviderTimeoutError(ProviderError):
    """Tiempo de espera excedido al consultar el proveedor externo."""


class InvalidProviderOutputError(ProviderError):
    """La respuesta del proveedor no contiene JSON analizable."""


def normalize_mime_type(raw_mime: str | None) -> str:
    """Normaliza MIME eliminando parámetros de códec (ej. 'audio/webm;codecs=opus' -> 'audio/webm')."""
    if not raw_mime:
        return "audio/webm"
    return raw_mime.split(";", 1)[0].strip().lower()


def build_safe_audio_filename(mime_type: str) -> str:
    ext = MIME_TO_EXTENSION.get(normalize_mime_type(mime_type), ".webm")
    return f"comando_voz{ext}"


def convert_audio_to_wav_in_memory(audio_bytes: bytes, input_mime: str) -> tuple[bytes, str]:
    """Convierte audio a WAV mono 16 kHz en memoria usando ffmpeg si está instalado."""
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return audio_bytes, normalize_mime_type(input_mime)

    proc = subprocess.run(
        [
            ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "wav",
            "pipe:1",
        ],
        input=audio_bytes,
        capture_output=True,
        timeout=10,
        check=False,
    )
    if proc.returncode == 0 and proc.stdout:
        return proc.stdout, "audio/wav"
    return audio_bytes, normalize_mime_type(input_mime)


def build_system_instruction(
    catalog: list[CatalogCommand],
    min_duration_ms: int = MIN_DURATION_MS,
    max_duration_ms: int = MAX_DURATION_MS,
) -> str:
    """Construye la instrucción estricta compartida para Gemini y Groq usando el catálogo real."""
    lines: list[str] = []
    for cmd in catalog:
        if not cmd.activo:
            continue
        code = cmd.codigo.strip().upper()
        hint = SPANISH_HINTS_BY_CODE.get(code)
        if hint:
            lines.append(f'- codigo "{code}": {cmd.nombre} (ejemplos: {hint})')
        else:
            lines.append(f'- codigo "{code}": {cmd.nombre}')

    lines.append(
        '- codigo "STOP": DETENER / PARADA GENERAL (ejemplos: detente, alto, para, frena, para todo, stop)'
    )
    catalog_block = "\n".join(lines)

    return (
        "Eres un intérprete inteligente de comandos por voz en español para un vehículo IoT virtual.\n"
        "Tu tarea es transcribir (si recibes audio) e interpretar la intención real del usuario "
        "hacia UNA sola acción válida del catálogo autorizado, o bien detectar un comando de control de conversación.\n\n"
        "CATÁLOGO REAL AUTORIZADO:\n"
        f"{catalog_block}\n\n"
        "REGLAS ESTRICTAS DE INTERPRETACIÓN Y SEGURIDAD:\n"
        "1. Devuelve EXCLUSIVAMENTE un objeto JSON válido con las claves exactas:\n"
        '   {"valido": boolean, "transcripcion": string, "codigo": string o null, "duracion_ms": integer, "motivo": string o null, "accion_conversacion": "CONFIRMAR" | "DESCARTAR" | "DEJAR_DE_ESCUCHAR" | null}\n'
        "2. RAZONAMIENTO DE OPUESTOS, INDIRECTAS Y CORRECCIONES:\n"
        "   - Si el usuario pide explícitamente 'lo contrario', 'lo opuesto', 'al revés' o 'lado opuesto' de un movimiento del catálogo, "
        "DEDUCE el movimiento opuesto exacto del catálogo y explica brevemente en 'motivo':\n"
        "     * lo contrario de avanzar -> C (RETROCEDER)\n"
        "     * lo contrario de retroceder -> B (AVANZAR)\n"
        "     * lo contrario de avanzar a la izquierda / recto izquierda -> I (RECTO DERECHA)\n"
        "     * lo contrario de avanzar a la derecha / recto derecha -> G (RECTO IZQUIERDA)\n"
        "     * lo contrario de girar a la izquierda -> N (GIRO DERECHA)\n"
        "     * lo contrario de girar a la derecha -> M (GIRO IZQUIERDA)\n"
        "     * lo contrario de diagonal a la izquierda -> F (DIAGONAL DERECHA)\n"
        "     * lo contrario de diagonal a la derecha -> D (DIAGONAL IZQUIERDA)\n"
        "   - Si la frase contiene una corrección hacia una sola acción final (ej. 'en lugar de ir a la izquierda, avanza a la derecha' o 'no, mejor retrocede'), "
        "resuelve al movimiento final único.\n"
        "3. CONTROL DE CONVERSACIÓN FLUIDA (NO son movimientos del vehículo; pon valido=false, codigo=null, duracion_ms=0):\n"
        "   - Si pide terminar la escucha ('deja de escuchar', 'apaga el micrófono', 'terminar conversación', 'adiós'): accion_conversacion='DEJAR_DE_ESCUCHAR'.\n"
        "   - Si únicamente confirma una propuesta previa ('confirmar', 'sí', 'sí ejecuta', 'ejecutar', 'de acuerdo'): accion_conversacion='CONFIRMAR'.\n"
        "   - Si únicamente descarta una propuesta previa ('descartar', 'cancela la propuesta', 'olvídalo'): accion_conversacion='DESCARTAR'.\n"
        "4. Si la instrucción es un movimiento válido: valido=true, accion_conversacion=null, codigo DEBE ser exactamente uno de los códigos del catálogo "
        f"(o \"STOP\"), duracion_ms DEBE ser un entero entre {min_duration_ms} y {max_duration_ms} (usa 700 por defecto; "
        "si dice 'un poco' usa 500, si dice 'más' usa 900).\n"
        "5. RECHAZA SIEMPRE (valido=false, codigo=null, duracion_ms=0, accion_conversacion=null) en cualquiera de estos casos:\n"
        "   - Silencio, ruido de fondo o audio ininteligible.\n"
        "   - Conversación casual, saludos o frases sin relación con el vehículo.\n"
        "   - Negaciones puras sin alternativa (ej. 'no avances', 'no te muevas', 'mejor no gires', 'nunca retrocedas').\n"
        "   - Órdenes realmente ambiguas sin dirección deducible (ej. 'muévete por ahí', 'haz algo').\n"
        "   - Órdenes múltiples simultáneas o secuenciales (ej. 'avanza y gira a la izquierda', 'primero retrocede y luego luces').\n"
        "   - Movimientos que NO estén en el catálogo autorizado, rutas HTTP, SQL o código.\n"
        "6. Nunca inventes códigos ni rutas. Responde únicamente con el JSON."
    )


def parse_json_response(raw_text: str) -> dict[str, Any]:
    """Analiza texto JSON devuelto por el proveedor, tolerando cercas de código si ocurren."""
    if not isinstance(raw_text, str) or not raw_text.strip():
        raise InvalidProviderOutputError("El proveedor devolvió una respuesta vacía.")

    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.strip("`").strip()
        if cleaned.lower().startswith("json"):
            cleaned = cleaned[4:].strip()

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise InvalidProviderOutputError(f"JSON inválido devuelto por el proveedor IA: {exc.msg}") from exc

    if not isinstance(parsed, dict):
        raise InvalidProviderOutputError("La respuesta JSON del proveedor no es un objeto.")
    return parsed


def _is_quota_error(exc: Exception) -> bool:
    status_code = getattr(exc, "status_code", None) or getattr(exc, "code", None)
    if status_code == 429:
        return True
    msg = str(exc).lower()
    return "429" in msg or "resource_exhausted" in msg or "rate limit" in msg or "quota" in msg


class VoiceAIProvider(ABC):
    """Interfaz común para proveedores de IA intercambiables."""

    name: str

    @property
    @abstractmethod
    def model_name(self) -> str:
        raise NotImplementedError

    @abstractmethod
    def is_configured(self) -> bool:
        raise NotImplementedError

    @abstractmethod
    def interpret_audio(
        self,
        audio_bytes: bytes,
        mime_type: str,
        catalog: list[CatalogCommand],
        *,
        min_duration_ms: int = MIN_DURATION_MS,
        max_duration_ms: int = MAX_DURATION_MS,
    ) -> dict[str, Any]:
        raise NotImplementedError

    @abstractmethod
    def interpret_text(
        self,
        text: str,
        catalog: list[CatalogCommand],
        *,
        min_duration_ms: int = MIN_DURATION_MS,
        max_duration_ms: int = MAX_DURATION_MS,
    ) -> dict[str, Any]:
        raise NotImplementedError


class GeminiVoiceProvider(VoiceAIProvider):
    """Adaptador oficial para Google Gemini API mediante `google-genai`."""

    name = "gemini"

    def __init__(self, api_key: str | None = None, model: str | None = None) -> None:
        self._api_key = (api_key if api_key is not None else os.getenv("GEMINI_API_KEY", "")).strip()
        self._model = (model if model is not None else os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")).strip()

    @property
    def model_name(self) -> str:
        return self._model or "gemini-3.5-flash-lite"

    def is_configured(self) -> bool:
        return bool(self._api_key)

    def _build_client(self):
        if not self.is_configured():
            raise ProviderConfigError(
                "GEMINI_API_KEY no está configurada en el archivo .env del servidor auxiliar."
            )
        from google import genai  # type: ignore

        return genai.Client(api_key=self._api_key)

    def interpret_audio(
        self,
        audio_bytes: bytes,
        mime_type: str,
        catalog: list[CatalogCommand],
        *,
        min_duration_ms: int = MIN_DURATION_MS,
        max_duration_ms: int = MAX_DURATION_MS,
    ) -> dict[str, Any]:
        from google.genai import types  # type: ignore

        client = self._build_client()
        instruction = build_system_instruction(catalog, min_duration_ms, max_duration_ms)
        clean_mime = normalize_mime_type(mime_type)
        if clean_mime in ("audio/m4a", "audio/x-m4a"):
            clean_mime = "audio/mp4"

        def _call(data: bytes, mime: str) -> dict[str, Any]:
            response = client.models.generate_content(
                model=self.model_name,
                contents=[
                    instruction,
                    types.Part.from_bytes(data=data, mime_type=mime),
                ],
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.0,
                ),
            )
            return parse_json_response(response.text or "")

        try:
            return _call(audio_bytes, clean_mime)
        except Exception as exc:
            if _is_quota_error(exc):
                raise QuotaExceededError(
                    "Cuota gratuita de Gemini agotada (HTTP 429). Espera unos segundos o cambia a Groq sin activar pagos."
                ) from exc
            # Si el formato no fue aceptado por el modelo, intentar conversión a WAV en memoria
            if clean_mime != "audio/wav" and shutil.which("ffmpeg"):
                wav_bytes, wav_mime = convert_audio_to_wav_in_memory(audio_bytes, clean_mime)
                if wav_mime == "audio/wav":
                    try:
                        return _call(wav_bytes, wav_mime)
                    except Exception as retry_exc:
                        if _is_quota_error(retry_exc):
                            raise QuotaExceededError(
                                "Cuota gratuita de Gemini agotada (HTTP 429). Espera o cambia de proveedor."
                            ) from retry_exc
                        raise ProviderError(f"Error en Gemini API: {retry_exc}") from retry_exc
            if isinstance(exc, ProviderError):
                raise
            raise ProviderError(f"Error al interpretar audio con Gemini: {exc}") from exc

    def interpret_text(
        self,
        text: str,
        catalog: list[CatalogCommand],
        *,
        min_duration_ms: int = MIN_DURATION_MS,
        max_duration_ms: int = MAX_DURATION_MS,
    ) -> dict[str, Any]:
        from google.genai import types  # type: ignore

        client = self._build_client()
        instruction = build_system_instruction(catalog, min_duration_ms, max_duration_ms)
        prompt = f"{instruction}\n\nInstrucción recibida del usuario: \"{text.strip()}\""
        try:
            response = client.models.generate_content(
                model=self.model_name,
                contents=[prompt],
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.0,
                ),
            )
            return parse_json_response(response.text or "")
        except Exception as exc:
            if _is_quota_error(exc):
                raise QuotaExceededError(
                    "Cuota gratuita de Gemini agotada (HTTP 429). Espera o cambia de proveedor sin activar pagos."
                ) from exc
            if isinstance(exc, ProviderError):
                raise
            raise ProviderError(f"Error al interpretar texto con Gemini: {exc}") from exc


class GroqVoiceProvider(VoiceAIProvider):
    """Adaptador oficial para Groq (Whisper STT + Chat Completions JSON)."""

    name = "groq"

    def __init__(
        self,
        api_key: str | None = None,
        stt_model: str | None = None,
        chat_model: str | None = None,
    ) -> None:
        self._api_key = (api_key if api_key is not None else os.getenv("GROQ_API_KEY", "")).strip()
        self._stt_model = (
            stt_model if stt_model is not None else os.getenv("GROQ_STT_MODEL", "whisper-large-v3-turbo")
        ).strip()
        self._chat_model = (
            chat_model if chat_model is not None else os.getenv("GROQ_CHAT_MODEL", "openai/gpt-oss-20b")
        ).strip()

    @property
    def model_name(self) -> str:
        return f"{self._stt_model} + {self._chat_model}"

    def is_configured(self) -> bool:
        return bool(self._api_key)

    def _build_client(self):
        if not self.is_configured():
            raise ProviderConfigError(
                "GROQ_API_KEY no está configurada en el archivo .env del servidor auxiliar."
            )
        from groq import Groq  # type: ignore

        return Groq(api_key=self._api_key)

    def _classify_transcript(
        self,
        client: Any,
        transcript: str,
        catalog: list[CatalogCommand],
        min_duration_ms: int,
        max_duration_ms: int,
    ) -> dict[str, Any]:
        clean_text = (transcript or "").strip()
        if not clean_text:
            return {
                "valido": False,
                "transcripcion": "",
                "codigo": None,
                "duracion_ms": 0,
                "motivo": "No se detectó voz inteligible en el audio.",
            }

        instruction = build_system_instruction(catalog, min_duration_ms, max_duration_ms)
        completion = client.chat.completions.create(
            model=self._chat_model,
            messages=[
                {"role": "system", "content": instruction},
                {"role": "user", "content": clean_text},
            ],
            response_format={"type": "json_object"},
            temperature=0.0,
        )
        content = completion.choices[0].message.content if completion.choices else ""
        parsed = parse_json_response(content or "")
        # Preservar la transcripción fiel de Whisper si el chat la omitió
        if not isinstance(parsed.get("transcripcion"), str) or not parsed.get("transcripcion", "").strip():
            parsed["transcripcion"] = clean_text
        return parsed

    def interpret_audio(
        self,
        audio_bytes: bytes,
        mime_type: str,
        catalog: list[CatalogCommand],
        *,
        min_duration_ms: int = MIN_DURATION_MS,
        max_duration_ms: int = MAX_DURATION_MS,
    ) -> dict[str, Any]:
        client = self._build_client()
        safe_name = build_safe_audio_filename(mime_type)
        try:
            transcription = client.audio.transcriptions.create(
                file=(safe_name, audio_bytes),
                model=self._stt_model,
                language="es",
                response_format="json",
            )
            transcript_text = getattr(transcription, "text", "") or ""
            return self._classify_transcript(
                client,
                transcript_text,
                catalog,
                min_duration_ms,
                max_duration_ms,
            )
        except Exception as exc:
            if _is_quota_error(exc):
                raise QuotaExceededError(
                    "Cuota gratuita de Groq agotada (HTTP 429). Espera unos segundos o cambia a Gemini sin activar pagos."
                ) from exc
            if isinstance(exc, ProviderError):
                raise
            raise ProviderError(f"Error al procesar audio con Groq: {exc}") from exc

    def interpret_text(
        self,
        text: str,
        catalog: list[CatalogCommand],
        *,
        min_duration_ms: int = MIN_DURATION_MS,
        max_duration_ms: int = MAX_DURATION_MS,
    ) -> dict[str, Any]:
        client = self._build_client()
        try:
            return self._classify_transcript(
                client,
                text,
                catalog,
                min_duration_ms,
                max_duration_ms,
            )
        except Exception as exc:
            if _is_quota_error(exc):
                raise QuotaExceededError(
                    "Cuota gratuita de Groq agotada (HTTP 429). Espera o cambia de proveedor sin activar pagos."
                ) from exc
            if isinstance(exc, ProviderError):
                raise
            raise ProviderError(f"Error al interpretar texto con Groq: {exc}") from exc


def create_provider_registry() -> dict[str, VoiceAIProvider]:
    """Crea el registro de adaptadores intercambiables configurados desde variables de entorno."""
    return {
        "gemini": GeminiVoiceProvider(),
        "groq": GroqVoiceProvider(),
    }
