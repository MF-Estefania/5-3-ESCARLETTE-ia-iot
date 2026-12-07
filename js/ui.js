// Módulo de interfaz DOM para SCARLETTE VOZ · IA (Práctica 5.3).
// Usa exclusivamente textContent y nodos DOM seguros (nunca innerHTML con datos remotos o de IA).

import { VOICE_COMMAND_REFERENCE } from "./config.js";
import { VOICE_STATES } from "./command-controller.js";

const MAX_CONSOLE_ENTRIES = 120;

export class VoiceUI {
  constructor() {
    this.el = {
      main: document.getElementById("main-content"),
      mobileTabs: Array.from(document.querySelectorAll(".mobile-tab-btn")),

      indIaDot: document.getElementById("ind-ia-dot"),
      indIaText: document.getElementById("ind-ia-text"),
      indApiDot: document.getElementById("ind-api-dot"),
      indApiText: document.getElementById("ind-api-text"),
      indWsDot: document.getElementById("ind-ws-dot"),
      indWsText: document.getElementById("ind-ws-text"),
      indRdsDot: document.getElementById("ind-rds-dot"),
      indRdsText: document.getElementById("ind-rds-text"),

      stateBadge: document.getElementById("voice-state-badge"),
      modeBadge: document.getElementById("mode-badge"),
      providerSelect: document.getElementById("provider-select"),

      waveCanvas: document.getElementById("waveform-canvas"),
      micStatusText: document.getElementById("mic-status-text"),
      recordTimerText: document.getElementById("record-timer-text"),

      btnConverse: document.getElementById("btn-converse"),
      btnConverseLabel: document.getElementById("btn-converse-label"),
      btnRecord: document.getElementById("btn-record"),
      btnFinishRecord: document.getElementById("btn-finish-record"),
      btnCancelRecord: document.getElementById("btn-cancel-record"),
      btnStopDirect: document.getElementById("btn-stop-direct"),
      btnStopConn: document.getElementById("btn-stop-conn"),

      textFallbackForm: document.getElementById("text-fallback-form"),
      textTestInput: document.getElementById("text-test-input"),
      btnSendText: document.getElementById("btn-send-text"),
      textTestModeHint: document.getElementById("text-test-mode-hint"),

      transcriptText: document.getElementById("transcript-text"),
      proposedCodeBadge: document.getElementById("proposed-code-badge"),
      proposalJsonView: document.getElementById("proposal-json-view"),
      btnConfirmProposal: document.getElementById("btn-confirm-proposal"),
      btnDiscardProposal: document.getElementById("btn-discard-proposal"),

      stageProposal: document.getElementById("stage-proposal"),
      stageHttp: document.getElementById("stage-http"),
      stageWss: document.getElementById("stage-wss"),
      stageLatency: document.getElementById("stage-latency"),

      catalogCountPill: document.getElementById("catalog-count-pill"),
      catalogTbody: document.getElementById("catalog-tbody"),

      sessionUserPill: document.getElementById("session-user-pill"),
      authFeedback: document.getElementById("auth-feedback"),
      loginForm: document.getElementById("login-form"),
      loginUser: document.getElementById("login-user"),
      loginPass: document.getElementById("login-pass"),
      btnLogin: document.getElementById("btn-login"),
      btnLogout: document.getElementById("btn-logout"),

      vehicleSelect: document.getElementById("vehicle-select"),
      btnWsConnect: document.getElementById("btn-ws-connect"),
      btnRefreshHealth: document.getElementById("btn-refresh-health"),

      toggleLocalMode: document.getElementById("toggle-local-mode"),
      btnArmToggle: document.getElementById("btn-arm-toggle"),

      btnSimFault: document.getElementById("btn-sim-fault"),
      btnClearConsole: document.getElementById("btn-clear-console"),
      eventConsole: document.getElementById("event-console")
    };

    this.catalogRows = new Map();
    this.#bindMobileTabs();
    this.drawWaveform(null, 0);
  }

  #bindMobileTabs() {
    for (const btn of this.el.mobileTabs) {
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("data-tab") || "conexion";
        this.setMobileTab(target);
      });
    }
  }

  setMobileTab(tabName) {
    if (this.el.main) {
      this.el.main.setAttribute("data-active-tab", tabName);
    }
    for (const btn of this.el.mobileTabs) {
      const active = btn.getAttribute("data-tab") === tabName;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    }
  }

  setIndicator(which, level, text) {
    const map = {
      ia: [this.el.indIaDot, this.el.indIaText],
      api: [this.el.indApiDot, this.el.indApiText],
      ws: [this.el.indWsDot, this.el.indWsText],
      rds: [this.el.indRdsDot, this.el.indRdsText]
    };
    const pair = map[which];
    if (!pair || !pair[0] || !pair[1]) return;
    pair[0].className = `status-dot dot-${level}`;
    pair[1].textContent = text;
  }

  setAuthFeedback(message, isOk = false) {
    const box = this.el.authFeedback;
    if (!box) return;
    if (!message) {
      box.hidden = true;
      box.textContent = "";
      box.classList.remove("is-ok");
      return;
    }
    box.hidden = false;
    box.textContent = message;
    box.classList.toggle("is-ok", Boolean(isOk));
  }

  setAuthenticatedUI(usuario) {
    const loggedIn = Boolean(usuario);
    if (this.el.sessionUserPill) {
      this.el.sessionUserPill.textContent = loggedIn
        ? `${usuario.nombre_usuario} (${usuario.rol})`
        : "Sin sesión";
      this.el.sessionUserPill.className = loggedIn
        ? "overlay-pill pill-ok"
        : "overlay-pill pill-muted";
    }
    if (this.el.btnLogin) this.el.btnLogin.hidden = loggedIn;
    if (this.el.btnLogout) this.el.btnLogout.hidden = !loggedIn;
    if (this.el.loginUser) this.el.loginUser.disabled = loggedIn;
    if (this.el.loginPass) {
      this.el.loginPass.disabled = loggedIn;
      if (loggedIn) this.el.loginPass.value = "";
    }
    if (this.el.vehicleSelect) this.el.vehicleSelect.disabled = !loggedIn;
    if (this.el.btnWsConnect) this.el.btnWsConnect.disabled = !loggedIn;
  }

  setVehicles(vehicles, selectedId) {
    const sel = this.el.vehicleSelect;
    if (!sel) return;
    sel.replaceChildren();

    if (!Array.isArray(vehicles) || vehicles.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Sin vehículos disponibles";
      sel.appendChild(opt);
      return;
    }

    for (const v of vehicles) {
      const opt = document.createElement("option");
      opt.value = String(v.id_vehiculo);
      const label = `#${v.id_vehiculo} ${v.nombre || "Vehículo"}${v.estado_comercial ? ` (${v.estado_comercial})` : ""}`;
      opt.textContent = label;
      if (Number(v.id_vehiculo) === Number(selectedId)) {
        opt.selected = true;
      }
      sel.appendChild(opt);
    }
  }

  setWsButtonState(connected) {
    if (!this.el.btnWsConnect) return;
    this.el.btnWsConnect.textContent = connected ? "Desconectar WSS" : "Conectar WSS";
  }

  updateControllerState({ state, armed, localMode, hasProposal, inFlight }) {
    if (this.el.stateBadge) {
      const classByState = {
        [VOICE_STATES.DISARMED]: "state-badge state-disarmed",
        [VOICE_STATES.RECORDING]: "state-badge state-recording",
        [VOICE_STATES.INTERPRETING]: "state-badge state-interpreting",
        [VOICE_STATES.PROPOSAL]: "state-badge state-proposal",
        [VOICE_STATES.CONFIRMED]: "state-badge state-confirmed",
        [VOICE_STATES.ERROR]: "state-badge state-error"
      };
      this.el.stateBadge.className = classByState[state] || "state-badge state-disarmed";
      this.el.stateBadge.textContent = armed && state === VOICE_STATES.DISARMED ? "ARMADO" : state;
    }

    if (this.el.modeBadge) {
      this.el.modeBadge.textContent = localMode ? "MODO LOCAL" : armed ? "REMOTO ARMADO" : "REMOTO DESARMADO";
      this.el.modeBadge.className = localMode ? "overlay-pill pill-local" : "overlay-pill pill-remote";
    }

    if (this.el.btnArmToggle) {
      this.el.btnArmToggle.textContent = armed ? "Desarmar control" : "Habilitar control";
    }

    if (this.el.btnConfirmProposal) {
      this.el.btnConfirmProposal.disabled = !hasProposal || inFlight;
    }
    if (this.el.btnDiscardProposal) {
      this.el.btnDiscardProposal.disabled = !hasProposal || inFlight;
    }

    const busy = state === VOICE_STATES.RECORDING || state === VOICE_STATES.INTERPRETING;
    if (this.el.btnRecord) this.el.btnRecord.disabled = busy || this.conversingActive;
    if (this.el.btnFinishRecord) this.el.btnFinishRecord.disabled = state !== VOICE_STATES.RECORDING;
    if (this.el.btnCancelRecord) this.el.btnCancelRecord.disabled = !busy && !this.conversingActive;
    if (this.el.btnSendText) this.el.btnSendText.disabled = busy;
  }

  setConversationUI(active) {
    this.conversingActive = Boolean(active);
    if (this.el.btnConverseLabel) {
      this.el.btnConverseLabel.textContent = active ? "Dejar de escuchar" : "Escuchar";
    }
    if (this.el.btnConverse) {
      this.el.btnConverse.classList.toggle("cv-btn-mint", active);
      this.el.btnConverse.classList.toggle("cv-btn-primary", !active);
    }
    if (this.el.btnRecord) {
      this.el.btnRecord.disabled = active;
    }
    if (this.el.btnCancelRecord) {
      this.el.btnCancelRecord.disabled = !active;
    }
  }

  setMicStatus(text, highlightTextFallback = false) {
    if (this.el.micStatusText) {
      this.el.micStatusText.textContent = text;
    }
    if (this.el.textFallbackForm) {
      this.el.textFallbackForm.classList.toggle("is-highlighted", Boolean(highlightTextFallback));
    }
  }

  setRecordTimer(elapsedMs, maxMs) {
    if (!this.el.recordTimerText) return;
    const elapsedSec = (elapsedMs / 1000).toFixed(1);
    const maxSec = (maxMs / 1000).toFixed(1);
    this.el.recordTimerText.textContent = `${elapsedSec} / ${maxSec} s`;
  }

  drawWaveform(samples, rms = 0) {
    const canvas = this.el.waveCanvas;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Línea base central
    ctx.strokeStyle = "rgba(255, 139, 200, 0.2)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    if (!samples || samples.length === 0) return;

    ctx.strokeStyle = rms > 0.025 ? "#39e6a3" : "#ff2d8d";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    const step = w / samples.length;
    for (let i = 0; i < samples.length; i += 1) {
      const x = i * step;
      const y = h / 2 + samples[i] * (h * 0.44);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  renderProposal(proposal, meta = {}) {
    if (proposal) {
      if (this.el.transcriptText) {
        this.el.transcriptText.textContent = `"${proposal.transcripcion}"`;
      }
      if (this.el.proposedCodeBadge) {
        const idTag = proposal.id_comando ? ` · ID #${proposal.id_comando}` : "";
        this.el.proposedCodeBadge.textContent = `${proposal.codigo} · ${proposal.nombre_comando}${idTag}`;
        this.el.proposedCodeBadge.className =
          proposal.codigo === "STOP" ? "code-pill code-stop" : "code-pill code-valid";
      }
      if (this.el.proposalJsonView) {
        const displayObj = {
          valido: proposal.valido,
          transcripcion: proposal.transcripcion,
          codigo: proposal.codigo,
          duracion_ms: proposal.duracion_ms,
          ...(proposal.motivo ? { razonamiento: proposal.motivo } : {}),
          proveedor: proposal.proveedor,
          modelo: proposal.modelo
        };
        this.el.proposalJsonView.textContent = JSON.stringify(displayObj, null, 2);
      }
      this.setStage("proposal", `Propuesta: ${proposal.codigo}`, "ok");
      this.setStage("latency", `IA: ${proposal.latencia_ms || 0} ms`, "ok");
      this.highlightCatalogCode(proposal.codigo);
      return;
    }

    if (meta.rejected) {
      if (this.el.transcriptText) {
        const rawT = meta.raw?.transcripcion ? `"${meta.raw.transcripcion}" — ` : "";
        this.el.transcriptText.textContent = `${rawT}Rechazada: ${meta.motivo || "inválida"}`;
      }
      if (this.el.proposedCodeBadge) {
        this.el.proposedCodeBadge.textContent = "Rechazada";
        this.el.proposedCodeBadge.className = "code-pill code-rejected";
      }
      if (this.el.proposalJsonView) {
        const rejectedObj = {
          valido: false,
          transcripcion: meta.raw?.transcripcion ?? "",
          codigo: null,
          duracion_ms: 0,
          motivo: meta.motivo || "Propuesta rechazada"
        };
        this.el.proposalJsonView.textContent = JSON.stringify(rejectedObj, null, 2);
      }
      this.setStage("proposal", "Propuesta: Rechazada", "warn");
      this.highlightCatalogCode(null);
      return;
    }

    if (meta.confirmed && meta.proposal) {
      this.setStage("proposal", `Confirmada: ${meta.proposal.codigo}`, "ok");
      return;
    }

    if (this.el.proposedCodeBadge) {
      this.el.proposedCodeBadge.textContent = "Sin propuesta";
      this.el.proposedCodeBadge.className = "code-pill code-empty";
    }
    if (this.el.proposalJsonView && meta.motivo) {
      this.el.proposalJsonView.textContent = JSON.stringify({ estado: meta.motivo }, null, 2);
    }
    this.highlightCatalogCode(null);
  }

  setStage(which, text, tone = "") {
    const map = {
      proposal: this.el.stageProposal,
      http: this.el.stageHttp,
      wss: this.el.stageWss,
      latency: this.el.stageLatency
    };
    const el = map[which];
    if (!el) return;
    el.textContent = text;
    el.className = tone ? `stage-chip is-${tone}` : "stage-chip";
  }

  renderCatalogTable(catalogMap = new Map()) {
    const tbody = this.el.catalogTbody;
    if (!tbody) return;
    tbody.replaceChildren();
    this.catalogRows.clear();

    const seen = new Set();
    const rows = [];

    for (const ref of VOICE_COMMAND_REFERENCE) {
      const real = catalogMap.get(ref.codigo);
      seen.add(ref.codigo);
      rows.push({
        codigo: ref.codigo,
        nombre: real ? real.nombre : ref.nombre,
        ejemplos: ref.ejemplos,
        real
      });
    }

    // Agregar cualquier comando personalizado activo del vehículo que no esté en la lista base
    for (const [code, cmd] of catalogMap.entries()) {
      if (!seen.has(code)) {
        rows.push({
          codigo: code,
          nombre: cmd.nombre,
          ejemplos: `"${cmd.nombre.toLowerCase()}"`,
          real: cmd
        });
      }
    }

    for (const item of rows) {
      const tr = document.createElement("tr");

      const tdCode = document.createElement("td");
      const strong = document.createElement("strong");
      strong.textContent = item.codigo;
      tdCode.appendChild(strong);

      const tdName = document.createElement("td");
      tdName.textContent = item.nombre;

      const tdExamples = document.createElement("td");
      tdExamples.textContent = item.ejemplos;

      const tdStatus = document.createElement("td");
      tdStatus.className = "text-end";
      const pill = document.createElement("span");
      if (item.codigo === "STOP") {
        pill.className = "cat-pill cat-stop";
        pill.textContent = "POST /detener";
      } else if (item.real) {
        pill.className = "cat-pill cat-ok";
        pill.textContent = `ID #${item.real.id_comando}`;
      } else {
        pill.className = "cat-pill cat-local";
        pill.textContent = "Sin cargar";
      }
      tdStatus.appendChild(pill);

      tr.append(tdCode, tdName, tdExamples, tdStatus);
      tbody.appendChild(tr);
      this.catalogRows.set(item.codigo, tr);
    }

    if (this.el.catalogCountPill) {
      if (catalogMap.size > 0) {
        this.el.catalogCountPill.textContent = `${catalogMap.size} activos en RDS + STOP`;
        this.el.catalogCountPill.className = "overlay-pill pill-ok";
      } else {
        this.el.catalogCountPill.textContent = "Referencia local (13 + STOP)";
        this.el.catalogCountPill.className = "overlay-pill pill-muted";
      }
    }
  }

  highlightCatalogCode(code) {
    for (const [key, row] of this.catalogRows.entries()) {
      row.classList.toggle("row-active", Boolean(code) && key === code);
    }
  }

  appendLog(level, message, tagOverride = null) {
    const box = this.el.eventConsole;
    if (!box) return;

    const line = document.createElement("div");
    line.className = "log-line";

    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");

    const timeSpan = document.createElement("span");
    timeSpan.className = "log-time";
    timeSpan.textContent = `[${hh}:${mm}:${ss}]`;

    const tagSpan = document.createElement("span");
    const normLevel = ["info", "ok", "warn", "error", "wss"].includes(level) ? level : "info";
    tagSpan.className = `log-tag tag-${normLevel}`;
    tagSpan.textContent = tagOverride || normLevel.toUpperCase();

    const msgSpan = document.createElement("span");
    msgSpan.className = "log-msg";
    msgSpan.textContent = String(message || "");

    line.append(timeSpan, tagSpan, msgSpan);
    box.appendChild(line);

    while (box.childElementCount > MAX_CONSOLE_ENTRIES) {
      box.removeChild(box.firstElementChild);
    }
    box.scrollTop = box.scrollHeight;
  }

  clearConsole() {
    if (this.el.eventConsole) {
      this.el.eventConsole.replaceChildren();
    }
  }
}
