// Orquestador principal de SCARLETTE VOZ · IA (Práctica 5.3).
// Conecta captura de audio, servicio auxiliar de IA (Gemini / Groq), controlador seguro,
// 21 APIs REST en AWS EC2, canal WSS y UI responsiva.

import { APP_CONFIG } from "./config.js";
import { ApiClient } from "./api-client.js";
import { WsClient } from "./ws-client.js";
import { AudioManager } from "./audio-manager.js";
import { AiClient } from "./ai-client.js";
import { CommandController } from "./command-controller.js";
import { VoiceUI } from "./ui.js";

const ui = new VoiceUI();
const api = new ApiClient(APP_CONFIG.API_BASE_URL, APP_CONFIG.REQUEST_TIMEOUT_MS);
const aiClient = new AiClient(APP_CONFIG.VOICE_API_BASE_URL, APP_CONFIG.AI_TIMEOUT_MS);

const runtime = {
  apiAvailable: false,
  rdsAvailable: false,
  iaAvailable: false,
  iaProviders: {},
  vehicleId: APP_CONFIG.DEFAULT_VEHICLE_ID,
  catalogReady: false,
  lastHttpMovementId: null,
  lastConfirmStartedAtMs: 0,
  lastWsEventAtMs: 0,
  healthTimer: null
};

const controller = new CommandController({
  localMode: true,
  adapter: api.createCommandAdapter(() => runtime.vehicleId),
  onStateChange: stateInfo => {
    ui.updateControllerState(stateInfo);
  },
  onProposalChange: (proposal, meta) => {
    ui.renderProposal(proposal, meta);
  },
  onDispatchEvent: evt => {
    if (evt.stage === "HTTP_ACCEPTED") {
      runtime.lastHttpMovementId = evt.id_movimiento ?? null;
      ui.setStage("http", `HTTP ${evt.status}${evt.id_movimiento ? ` #${evt.id_movimiento}` : ""}`, "ok");
      // No sobrescribir si el evento WSS ya llegó antes de resolverse el HTTP 201
      if (runtime.lastWsEventAtMs < runtime.lastConfirmStartedAtMs) {
        ui.setStage("wss", "WSS: esperando...", "warn");
      }
      if (evt.latencyMs !== undefined) {
        ui.setStage("latency", `REST: ${evt.latencyMs} ms`, "ok");
      }
    } else if (evt.stage === "HTTP_STOP_ACCEPTED") {
      ui.setStage("http", `STOP HTTP ${evt.status}`, "ok");
    } else if (evt.stage === "LOCAL_CONFIRMED") {
      ui.setStage("http", "HTTP: Modo Local", "warn");
      ui.setStage("wss", "WSS: sin envío", "warn");
    } else if (evt.stage === "LOCAL_STOP") {
      ui.setStage("http", "STOP Local", "warn");
    }
  },
  onLog: (level, msg) => {
    ui.appendLog(level, msg);
  }
});

const wsClient = new WsClient(api, {
  onStatusChange: (status, label) => {
    const levelMap = {
      connected: "ok",
      connecting: "warn",
      disconnected: "muted",
      error: "error"
    };
    ui.setIndicator("ws", levelMap[status] || "muted", label);
    ui.setWsButtonState(status === "connected");
  },
  onEvent: evt => {
    if (evt.tipo_evento !== "estado_inicial") {
      runtime.lastWsEventAtMs = performance.now();
    }
    const isCorrelated =
      runtime.lastHttpMovementId !== null &&
      evt.id_movimiento !== null &&
      Number(evt.id_movimiento) === Number(runtime.lastHttpMovementId);

    const idInfo = evt.id_movimiento ? ` #${evt.id_movimiento}` : "";
    const corrTag = isCorrelated ? " [correlacionado]" : "";
    const codeInfo = evt.codigo ? ` ${evt.codigo}` : "";
    const nameInfo = evt.nombre_comando ? ` · ${evt.nombre_comando}` : "";

    ui.setStage("wss", `WSS: ${evt.tipo_evento}${idInfo}`, "ok");
    ui.appendLog(
      "wss",
      `Evento WSS recibido (${evt.tipo_evento}) vehículo #${evt.id_vehiculo}:${codeInfo}${nameInfo}${idInfo}${corrTag}. (Nota: evento virtual en servidor, hardware desconectado.)`,
      "WSS"
    );
  },
  onDisconnect: (reason, { wasConnected }) => {
    if (wasConnected || controller.armed || controller.activeProposal) {
      controller.manejarFalloOSeguridad(`Pérdida de canal WSS (${reason}). Propuesta cancelada y control desarmado.`, {
        canReachRest: runtime.apiAvailable && api.isAuthenticated(),
        enterError: true
      });
    }
  },
  onLog: (level, msg) => ui.appendLog(level, msg, "WSS")
});

const audioManager = new AudioManager({
  onWaveform: (samples, rms) => ui.drawWaveform(samples, rms),
  onProgress: (elapsedMs, maxMs) => ui.setRecordTimer(elapsedMs, maxMs),
  onStateChange: ({ recording, conversing, phase, mimeType }) => {
    ui.setConversationUI(Boolean(conversing));
    if (conversing && phase === "speaking") {
      ui.setMicStatus(`Conversación activa · Escuchando frase (${mimeType || "audio"})...`);
    } else if (conversing) {
      ui.setMicStatus('Conversación activa · Habla natural (di "confirmar", "descartar" o "deja de escuchar")');
    } else if (recording) {
      ui.setMicStatus(`Grabando (${mimeType || "audio"})... Pulsa Finalizar o espera máx. 8 s`);
    } else {
      ui.setMicStatus("Micrófono listo · Escucha continua o grabación única (máx. 8 s / 2 MB)");
    }
  }
});

async function refreshDiagnostics() {
  const [coreHealth, aiHealth] = await Promise.all([api.checkHealth(), aiClient.checkHealth()]);

  runtime.apiAvailable = Boolean(coreHealth.apiAvailable);
  runtime.rdsAvailable = coreHealth.rdsState === "ok";
  runtime.iaAvailable = Boolean(aiHealth.available);
  runtime.iaProviders = aiHealth.providers || {};

  ui.setIndicator("api", coreHealth.apiAvailable ? "ok" : "error", coreHealth.apiLabel);
  ui.setIndicator(
    "rds",
    coreHealth.rdsState === "ok" ? "ok" : coreHealth.rdsState === "down" ? "error" : "muted",
    coreHealth.rdsLabel
  );
  ui.setIndicator(
    "ia",
    aiHealth.available ? "ok" : aiHealth.label === "Sin API Key" ? "warn" : "error",
    aiHealth.label
  );

  // Actualizar estado de proveedores en el selector
  if (ui.el.providerSelect && aiHealth.providers) {
    for (const opt of ui.el.providerSelect.options) {
      const info = aiHealth.providers[opt.value];
      const base = opt.value === "groq" ? "Groq (Whisper + Chat JSON)" : "Gemini (Audio JSON)";
      if (info && info.disponible) {
        opt.textContent = `${base} · Activo`;
      } else if (info && !info.disponible) {
        opt.textContent = `${base} · Sin clave`;
      } else {
        opt.textContent = base;
      }
    }
  }
}

async function loadVehicleCatalog(vehicleId) {
  runtime.vehicleId = Number(vehicleId);
  runtime.catalogReady = false;
  try {
    const commands = await api.getVehicleCommands(runtime.vehicleId);
    controller.actualizarCatalogo(commands);
    runtime.catalogReady = controller.getCatalogMap().size > 0;
    ui.renderCatalogTable(controller.getCatalogMap());
    ui.appendLog(
      "ok",
      `Catálogo real cargado para vehículo #${runtime.vehicleId}: ${controller.getCatalogMap().size} comandos activos.`
    );
  } catch (error) {
    controller.actualizarCatalogo([]);
    ui.renderCatalogTable(new Map());
    ui.appendLog("error", `No se pudo cargar el catálogo real (#${runtime.vehicleId}): ${error.message || error}`);
  }
}

async function hydrateAuthenticatedSession(usuario) {
  ui.setAuthenticatedUI(usuario);
  ui.setAuthFeedback(`Sesión activa como ${usuario.nombre_usuario} (${usuario.rol}).`, true);

  try {
    const vehicles = await api.getVehicles(usuario?.rol);
    if (vehicles.length > 0) {
      const preferred = vehicles.find(v => Number(v.id_vehiculo) === APP_CONFIG.DEFAULT_VEHICLE_ID) || vehicles[0];
      runtime.vehicleId = Number(preferred.id_vehiculo);
      ui.setVehicles(vehicles, runtime.vehicleId);
      await loadVehicleCatalog(runtime.vehicleId);
      await wsClient.connect(runtime.vehicleId);
    } else {
      ui.setVehicles([], null);
      ui.appendLog("warn", "Tu usuario no tiene vehículos asignados en AWS.");
    }
  } catch (error) {
    ui.appendLog("error", `Error al cargar vehículos/WSS: ${error.message || error}`);
  }
}

function getSelectedProvider() {
  return ui.el.providerSelect?.value || APP_CONFIG.DEFAULT_PROVIDER;
}

const CLIENT_STOP_LISTENING_RE =
  /\b(?:deja\s+de\s+escuchar|dejar\s+de\s+escuchar|para\s+de\s+escuchar|deten(?:er)?\s+la\s+escucha|apaga(?:r)?\s+(?:el\s+)?microfono|cierra(?:r)?\s+(?:el\s+)?microfono|termina(?:r)?\s+(?:la\s+)?conversacion|ya\s+no\s+escuches|silenciar\s+microfono|adios|hasta\s+luego|nos\s+vemos|chao|chau|bye)\b/i;

function normalizeTextForMatch(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

async function processAiProposal(proposal, roundtripMs, providerLabel) {
  ui.appendLog(
    "info",
    `Respuesta IA recibida (${roundtripMs ?? proposal.latencia_ms ?? 0} ms, ${proposal.proveedor || providerLabel}): "${proposal.transcripcion || ""}"`,
    "PROPUESTA"
  );

  // Manejo de acciones conversacionales (confirmar, descartar, dejar de escuchar / adiós)
  const plainTranscript = normalizeTextForMatch(proposal.transcripcion);
  let convAction = proposal.accion_conversacion || null;
  if (!convAction && CLIENT_STOP_LISTENING_RE.test(plainTranscript)) {
    convAction = "DEJAR_DE_ESCUCHAR";
  }

  if (convAction === "DEJAR_DE_ESCUCHAR") {
    audioManager.stopConversation();
    controller.finalizarInterpretacionSinCambio();
    ui.setMicStatus(`Escucha detenida por orden de voz ("${proposal.transcripcion || "adiós"}"). Micrófono liberado.`);
    ui.appendLog("info", `Conversación finalizada por orden de voz ("${proposal.transcripcion || "adiós"}"). Micrófono apagado.`, "VOZ");
    return;
  }
  if (convAction === "CONFIRMAR") {
    if (controller.activeProposal) {
      ui.appendLog("ok", 'Confirmación explícita por voz recibida ("confirmar"). Ejecutando orden...', "CONFIRMAR");
      await handleConfirmProposal();
    } else {
      controller.finalizarInterpretacionSinCambio();
      ui.appendLog("warn", 'Dijiste "confirmar", pero no hay ninguna propuesta pendiente.');
    }
    return;
  }
  if (convAction === "DESCARTAR") {
    if (controller.activeProposal) {
      controller.invalidarPropuesta("Propuesta descartada por orden de voz.");
      ui.appendLog("info", "Propuesta descartada por orden de voz.", "VOZ");
    } else {
      controller.finalizarInterpretacionSinCambio();
    }
    return;
  }

  const outcome = controller.recibirPropuesta(proposal);
  if (outcome.accepted) {
    if (!controller.localMode && !controller.armed) {
      ui.appendLog(
        "warn",
        "Propuesta lista, pero el control REMOTO está DESARMADO: pulsa 'Habilitar control' antes de confirmar para enviarla a AWS y Postman WSS."
      );
      ui.setMicStatus("Pulsa 'Habilitar control' en Conexión AWS antes de confirmar para enviar a Postman WSS.");
    } else {
      const hint = audioManager.isConversing()
        ? 'Di "confirmar" o pulsa Confirmar y ejecutar para enviarlo a AWS/WSS.'
        : "Pulsa Confirmar y ejecutar para enviarlo a AWS y Postman WSS.";
      ui.appendLog("info", hint, "CONFIRMAR");
    }
  }
}

async function handleToggleConversation() {
  if (audioManager.isConversing()) {
    audioManager.stopConversation();
    aiClient.abortPending();
    ui.appendLog("info", "Escucha continua detenida por botón. Micrófono liberado.", "VOZ");
    return;
  }

  if (!api.isAuthenticated()) {
    ui.setMicStatus("Inicia sesión en AWS antes de usar escucha continua con Gemini/Groq.", true);
    ui.appendLog("warn", "Inicia sesión en AWS para activar la conversación continua con IA real.");
    return;
  }

  try {
    ui.appendLog(
      "ok",
      'Conversación continua iniciada. Habla natural; di "confirmar" para ejecutar o "deja de escuchar" para apagar el micrófono.',
      "VOZ"
    );
    await audioManager.startConversation({
      onUtterance: async capture => {
        try {
          controller.iniciarInterpretacion();
          const provider = getSelectedProvider();
          ui.appendLog(
            "info",
            `Turno de voz capturado (${(capture.sizeBytes / 1024).toFixed(1)} KB, ${(capture.durationMs / 1000).toFixed(1)} s) -> ${provider.toUpperCase()}...`,
            "IA"
          );
          const { proposal, roundtripMs } = await aiClient.interpretAudio({
            blob: capture.blob,
            mimeType: capture.mimeType,
            durationMs: capture.durationMs,
            provider,
            vehicleId: runtime.vehicleId,
            token: api.getToken()
          });
          await processAiProposal(proposal, roundtripMs, provider);
        } catch (error) {
          handleAiOrCaptureError(error);
        } finally {
          if (audioManager.isConversing()) {
            audioManager.resumeConversationListening();
          }
        }
      },
      onError: err => {
        ui.appendLog("warn", err?.message || "Error en turno de conversación.");
      }
    });
  } catch (error) {
    handleAiOrCaptureError(error);
  }
}

async function handleRecordStart() {
  if (audioManager.isRecording() || audioManager.isConversing()) return;
  try {
    controller.iniciarGrabacion();
    ui.appendLog("info", "Captura de micrófono iniciada (límite 8 s / 2 MB)...", "VOZ");

    const capture = await audioManager.startRecording();
    if (!capture || capture.cancelled) {
      controller.cancelarCaptura("Grabación cancelada; pistas de micrófono liberadas.");
      return;
    }

    if (capture.likelySilent) {
      controller.cancelarCaptura("Solo se detectó silencio en el micrófono; no se envió a IA.");
      ui.renderProposal(null, {
        rejected: true,
        motivo: "Silencio detectado en el audio capturado.",
        raw: { transcripcion: "" }
      });
      return;
    }

    if (!api.isAuthenticated()) {
      controller.cancelarCaptura("Inicia sesión en AWS para enviar audio al servicio auxiliar de IA, o usa el texto de prueba en Modo Local.");
      ui.setMicStatus("Inicia sesión para interpretar audio real con Gemini/Groq", true);
      return;
    }

    controller.iniciarInterpretacion();
    const provider = getSelectedProvider();
    ui.appendLog(
      "info",
      `Enviando audio (${(capture.sizeBytes / 1024).toFixed(1)} KB, ${(capture.durationMs / 1000).toFixed(1)} s) a ${provider.toUpperCase()}...`,
      "IA"
    );

    const { proposal, roundtripMs } = await aiClient.interpretAudio({
      blob: capture.blob,
      mimeType: capture.mimeType,
      durationMs: capture.durationMs,
      provider,
      vehicleId: runtime.vehicleId,
      token: api.getToken()
    });

    await processAiProposal(proposal, roundtripMs, provider);
  } catch (error) {
    handleAiOrCaptureError(error);
  }
}

async function handleTextInterpretation(event) {
  event.preventDefault();
  const text = ui.el.textTestInput?.value?.trim() || "";
  if (!text) return;

  try {
    // Si hay sesión AWS y servicio auxiliar IA disponible, usa la API real (Gemini / Groq)
    if (api.isAuthenticated() && runtime.iaAvailable) {
      controller.iniciarInterpretacion();
      const provider = getSelectedProvider();
      ui.appendLog("info", `Interpretando texto de prueba vía ${provider.toUpperCase()}: "${text}"`, "IA");
      const { proposal, roundtripMs } = await aiClient.interpretText({
        text,
        provider,
        vehicleId: runtime.vehicleId,
        token: api.getToken()
      });
      await processAiProposal(proposal, roundtripMs, provider);
      return;
    }

    // Sin sesión o sin servicio IA aún configurado: solo permitido en Modo Local como simulador
    if (!controller.localMode) {
      ui.appendLog(
        "error",
        "En Modo Remoto se requiere sesión AWS y servicio auxiliar de IA disponible."
      );
      return;
    }

    ui.appendLog("info", `[LOCAL] Evaluando texto de prueba sin cuota externa: "${text}"`, "LOCAL");
    const simulated = aiClient.simulateLocalText(text);
    await processAiProposal(simulated, simulated.latencia_ms, "simulador-local");
  } catch (error) {
    handleAiOrCaptureError(error);
  }
}

function handleAiOrCaptureError(error) {
  if (error?.code === "NotAllowedError" || error?.code === "NotFoundError" || error?.code === "UNSUPPORTED") {
    controller.cancelarCaptura(error.message);
    ui.setMicStatus(error.message, true);
    return;
  }

  if (error?.isQuotaError) {
    controller.manejarFalloOSeguridad(
      "Cuota gratuita del proveedor IA agotada (HTTP 429). Cambia de proveedor o espera sin activar pagos.",
      { canReachRest: runtime.apiAvailable && api.isAuthenticated(), enterError: true }
    );
    return;
  }

  if (error?.isTimeout || error?.isInvalidJson) {
    controller.manejarFalloOSeguridad(error.message || "Fallo o timeout en la interpretación de IA.", {
      canReachRest: runtime.apiAvailable && api.isAuthenticated(),
      enterError: true
    });
    return;
  }

  controller.manejarFalloOSeguridad(error?.message || "Error inesperado durante la captura o interpretación.", {
    canReachRest: runtime.apiAvailable && api.isAuthenticated(),
    enterError: true
  });
}

async function handleConfirmProposal() {
  try {
    ui.appendLog("info", "Confirmación explícita pulsada por el usuario.", "CONFIRMAR");
    if (!controller.localMode && controller.armed && controller.activeProposal) {
      runtime.lastConfirmStartedAtMs = performance.now();
      ui.setStage("wss", "WSS: esperando...", "warn");
    }
    await controller.confirmarPropuesta({
      apiReady: runtime.apiAvailable,
      wsReady: wsClient.isConnected(),
      authenticated: api.isAuthenticated()
    });
  } catch (error) {
    controller.finalizarInterpretacionSinCambio();
    const msg = error.message || "No se pudo confirmar la propuesta.";
    ui.appendLog("error", msg);
    if (!controller.localMode && !controller.armed) {
      ui.setAuthFeedback("Pulsa 'Habilitar control' abajo antes de confirmar órdenes remotas.", false);
    }
  }
}

async function handleDirectStop(reason = "DETENER prioritario directo sin IA") {
  audioManager.cancelRecording();
  aiClient.abortPending();
  await controller.ejecutarStopDirecto({
    canReachRest: runtime.apiAvailable && api.isAuthenticated(),
    reason
  });
}

function bindEvents() {
  // Login AWS
  ui.el.loginForm?.addEventListener("submit", async event => {
    event.preventDefault();
    ui.setAuthFeedback("");
    const user = ui.el.loginUser?.value || "";
    const pass = ui.el.loginPass?.value || "";
    if (ui.el.btnLogin) ui.el.btnLogin.disabled = true;
    try {
      const { usuario, latencyMs } = await api.login(user, pass);
      ui.appendLog("ok", `Autenticado en AWS como ${usuario.nombre_usuario} (${latencyMs} ms).`);
      await hydrateAuthenticatedSession(usuario);
      await refreshDiagnostics();
    } catch (error) {
      ui.setAuthFeedback(error.message || "Error al iniciar sesión en AWS.", false);
      ui.appendLog("error", `Error de autenticación: ${error.message || error}`);
    } finally {
      if (ui.el.btnLogin) ui.el.btnLogin.disabled = false;
    }
  });

  // Logout
  ui.el.btnLogout?.addEventListener("click", async () => {
    await handleDirectStop("Cierre de sesión");
    wsClient.disconnect();
    await api.logout();
    controller.actualizarCatalogo([]);
    runtime.catalogReady = false;
    ui.setAuthenticatedUI(null);
    ui.setAuthFeedback("Sesión cerrada correctamente.", true);
    ui.renderCatalogTable(new Map());
    ui.appendLog("info", "Sesión cerrada y token eliminado de sessionStorage.");
  });

  // Cambio de vehículo
  ui.el.vehicleSelect?.addEventListener("change", async () => {
    const nextId = Number(ui.el.vehicleSelect.value);
    if (!Number.isInteger(nextId) || nextId <= 0) return;
    controller.desarmar("Cambio de vehículo.", { canReachRest: false });
    await loadVehicleCatalog(nextId);
    if (api.isAuthenticated()) {
      await wsClient.connect(nextId);
    }
  });

  // Conectar / desconectar WSS manualmente
  ui.el.btnWsConnect?.addEventListener("click", async () => {
    if (wsClient.isConnected()) {
      wsClient.disconnect();
      controller.desarmar("WSS desconectado manualmente.", {
        canReachRest: runtime.apiAvailable && api.isAuthenticated()
      });
    } else if (api.isAuthenticated()) {
      try {
        await wsClient.connect(runtime.vehicleId);
      } catch (error) {
        ui.appendLog("error", error.message || "Error al reconectar WSS.");
      }
    }
  });

  ui.el.btnRefreshHealth?.addEventListener("click", () => {
    void refreshDiagnostics();
  });

  // Modo Local predeterminado
  ui.el.toggleLocalMode?.addEventListener("change", () => {
    const nextLocal = Boolean(ui.el.toggleLocalMode.checked);
    controller.establecerModoLocal(nextLocal, {
      canReachRest: runtime.apiAvailable && api.isAuthenticated()
    });
  });

  // Habilitar / Desarmar control explícitamente
  ui.el.btnArmToggle?.addEventListener("click", () => {
    if (controller.armed) {
      controller.desarmar("Desarme manual por usuario.", {
        canReachRest: runtime.apiAvailable && api.isAuthenticated()
      });
      return;
    }
    try {
      controller.habilitarControl({
        apiReady: runtime.apiAvailable,
        wsReady: wsClient.isConnected(),
        authenticated: api.isAuthenticated(),
        catalogReady: runtime.catalogReady
      });
    } catch (error) {
      ui.appendLog("error", error.message || "No se pudo habilitar el control.");
    }
  });

  // Captura de voz (conversación continua + grabación única)
  ui.el.btnConverse?.addEventListener("click", () => void handleToggleConversation());
  ui.el.btnRecord?.addEventListener("click", () => void handleRecordStart());
  ui.el.btnFinishRecord?.addEventListener("click", () => audioManager.stopRecording());
  ui.el.btnCancelRecord?.addEventListener("click", () => {
    audioManager.stopConversation();
    audioManager.cancelRecording();
    aiClient.abortPending();
    controller.cancelarCaptura("Captura/escucha cancelada manualmente.");
  });

  // Texto de prueba
  ui.el.textFallbackForm?.addEventListener("submit", event => void handleTextInterpretation(event));

  // Confirmar / Descartar propuesta
  ui.el.btnConfirmProposal?.addEventListener("click", () => void handleConfirmProposal());
  ui.el.btnDiscardProposal?.addEventListener("click", () => {
    controller.invalidarPropuesta("Propuesta descartada por el usuario.");
    ui.appendLog("info", "Propuesta descartada manualmente; no se envió ninguna orden.");
  });

  // DETENER prioritario directo sin IA
  ui.el.btnStopDirect?.addEventListener("click", () => void handleDirectStop("DETENER directo (botón principal)"));
  ui.el.btnStopConn?.addEventListener("click", () => void handleDirectStop("DETENER directo (panel seguridad)"));

  // Botón de prueba de fallo controlado (Prueba D: JSON inválido / 429 simulado)
  ui.el.btnSimFault?.addEventListener("click", () => {
    controller.recibirPropuesta({
      valido: true,
      transcripcion: "avanza",
      codigo: "CODIGO_INVENTADO",
      duracion_ms: -999
    });
    controller.manejarFalloOSeguridad("Prueba D simulada: HTTP 429 / JSON inválido -> desarme seguro.", {
      canReachRest: runtime.apiAvailable && api.isAuthenticated(),
      enterError: true
    });
  });

  ui.el.btnClearConsole?.addEventListener("click", () => ui.clearConsole());

  // Atajo accesible de teclado: Escape o Alt+S dispara DETENER directo sin IA
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" || (event.altKey && event.key.toLowerCase() === "s")) {
      event.preventDefault();
      void handleDirectStop("DETENER directo por teclado (Esc)");
    }
  });

  // Seguridad al ocultar pantalla o cambiar de pestaña del navegador:
  // Libera micrófono y cancela propuestas sin confirmar (sin alarmar si solo cambias a Postman tras confirmar).
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      const wasUsingMic = audioManager.isRecording() || audioManager.isConversing();
      audioManager.stopConversation();
      audioManager.cancelRecording();
      aiClient.abortPending();

      if (controller.activeProposal) {
        controller.invalidarPropuesta("Pestaña oculta: propuesta pendiente cancelada por seguridad.");
        ui.appendLog("warn", "Pestaña oculta: propuesta sin confirmar cancelada por seguridad (confirma antes de cambiar a Postman).");
      } else if (wasUsingMic) {
        ui.appendLog("info", "Pestaña oculta: micrófono liberado automáticamente.");
      }
    }
  });

  window.addEventListener("pagehide", () => {
    audioManager.cancelRecording();
    aiClient.abortPending();
  });
}

async function bootstrap() {
  bindEvents();
  ui.renderCatalogTable(new Map());
  ui.updateControllerState({
    state: controller.state,
    armed: controller.armed,
    localMode: controller.localMode,
    hasProposal: false,
    inFlight: false
  });

  if (!AudioManager.isSupported()) {
    ui.setMicStatus("Micrófono/MediaRecorder no disponible en este navegador. Usa el texto de prueba.", true);
  }

  ui.appendLog("info", "SCARLETTE VOZ · IA iniciada en Modo LOCAL y DESARMADO (hardware desconectado).");
  await refreshDiagnostics();

  // Rehidratar sesión si existe token activo en sessionStorage
  if (api.isAuthenticated()) {
    try {
      const me = await api.getSession();
      if (me?.nombre_usuario) {
        await hydrateAuthenticatedSession(me);
      }
    } catch {
      api.clearToken();
      ui.setAuthenticatedUI(null);
    }
  }

  runtime.healthTimer = setInterval(() => {
    void refreshDiagnostics();
  }, APP_CONFIG.HEALTH_POLL_MS);
}

void bootstrap();
