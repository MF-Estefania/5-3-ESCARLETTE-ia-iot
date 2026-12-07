// Configuración centralizada de SCARLETTE VOZ · IA (Práctica 5.3)
// Reutiliza las 21 APIs existentes en AWS EC2 + WSS sin modificar contratos ni RDS.
// El servicio auxiliar de IA corre separado detrás de HTTPS en /voice.

function resolveVoiceApiBaseUrl() {
  try {
    if (typeof window !== "undefined" && window.location?.search) {
      const params = new URLSearchParams(window.location.search);
      const override = params.get("voiceApi");
      if (override && /^https?:\/\/[^/\s]+/i.test(override)) {
        return override.replace(/\/+$/, "");
      }
    }
  } catch {
    // Usar URL HTTPS por defecto
  }
  return "https://api-terreneitor-km2026.duckdns.org/voice";
}

export const APP_CONFIG = Object.freeze({
  APP_NAME: "SCARLETTE VOZ · IA",
  APP_SUBTITLE: "Práctica 5.3 · Control por voz con IA (Gemini / Groq), REST y WSS en AWS",
  AUTHOR_CREDITS: "Karen Marín · Ingeniería en Sistemas Computacionales · Implementación de Soluciones I © 2026",

  // Contratos reales existentes (21 APIs AWS EC2)
  API_BASE_URL: "https://api-terreneitor-km2026.duckdns.org",
  WS_BASE_URL: "wss://api-terreneitor-km2026.duckdns.org",
  SWAGGER_URL: "https://api-terreneitor-km2026.duckdns.org/docs",

  // Servicio auxiliar de IA independiente (HTTPS vía proxy inverso Nginx -> 127.0.0.1:8001)
  VOICE_API_BASE_URL: resolveVoiceApiBaseUrl(),
  VOICE_DOCS_URL: "https://api-terreneitor-km2026.duckdns.org/voice/docs",

  DEFAULT_VEHICLE_ID: 1,
  COMMAND_ORIGIN: "scarlette_voz",
  REQUEST_TIMEOUT_MS: 8000,
  AI_TIMEOUT_MS: 28000,
  HEALTH_POLL_MS: 20000,

  // Límites obligatorios de captura de audio y propuesta IA
  MAX_AUDIO_DURATION_MS: 8000,
  MIN_AUDIO_DURATION_MS: 350,
  MAX_AUDIO_BYTES: 2 * 1024 * 1024, // 2 MB
  MIN_SIMULATED_DURATION_MS: 500,
  MAX_SIMULATED_DURATION_MS: 1000,
  PROPOSAL_TTL_MS: 30000,

  // Reconexión WSS acotada (sin reenvío de comandos)
  WS_MAX_RECONNECT_ATTEMPTS: 5,
  WS_RECONNECT_BASE_MS: 1500,
  WS_RECONNECT_MAX_MS: 15000,

  // Proveedores gratuitos soportados
  PROVIDERS: Object.freeze([
    { id: "gemini", label: "Gemini (Audio Multimodal JSON)" },
    { id: "groq", label: "Groq (Whisper + Llama JSON)" }
  ]),
  DEFAULT_PROVIDER: "gemini"
});

// Referencia oficial de los 13 comandos del Terreneitor (#1) + STOP directo
// Los id_comando reales siempre se consultan dinámicamente desde GET /vehiculos/{id}/comandos.
export const VOICE_COMMAND_REFERENCE = Object.freeze([
  { codigo: "B", nombre: "AVANZAR", ejemplos: "\"Avanza\", \"muévete hacia adelante\", \"ve al frente\"" },
  { codigo: "C", nombre: "RETROCEDER", ejemplos: "\"Retrocede\", \"muévete hacia atrás\", \"reversa\"" },
  { codigo: "D", nombre: "DIAGONAL IZQUIERDA", ejemplos: "\"Avanza en diagonal a la izquierda\"" },
  { codigo: "E", nombre: "CONTROL / LUCES", ejemplos: "\"Enciende las luces\", \"control de luces\"" },
  { codigo: "F", nombre: "DIAGONAL DERECHA", ejemplos: "\"Avanza en diagonal a la derecha\"" },
  { codigo: "G", nombre: "RECTO IZQUIERDA", ejemplos: "\"Desplázate recto a la izquierda\", \"lateral izquierda\"" },
  { codigo: "H", nombre: "ENDEREZAR / JOROBAR", ejemplos: "\"Enderezar\", \"jorobar\", \"cambia la postura\"" },
  { codigo: "I", nombre: "RECTO DERECHA", ejemplos: "\"Desplázate recto a la derecha\", \"lateral derecha\"" },
  { codigo: "J", nombre: "DEMO", ejemplos: "\"Ejecuta demo\", \"inicia demostración\"" },
  { codigo: "K", nombre: "MUSICA", ejemplos: "\"Pon música\", \"activa la música\"" },
  { codigo: "L", nombre: "GIRO 360", ejemplos: "\"Giro de 360 grados\", \"da una vuelta completa\"" },
  { codigo: "M", nombre: "GIRO IZQUIERDA", ejemplos: "\"Gira a la izquierda\", \"dobla a la izquierda\"" },
  { codigo: "N", nombre: "GIRO DERECHA", ejemplos: "\"Gira a la derecha\", \"dobla a la derecha\"" },
  { codigo: "STOP", nombre: "DETENER (DIRECTO)", ejemplos: "\"Detente\", \"alto\", \"para todo\", botón DETENER" }
]);
