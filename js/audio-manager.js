// Módulo desacoplado de captura de micrófono (getUserMedia + MediaRecorder + AnalyserNode).
// Sin dependencias de DOM: reutilizable posteriormente dentro de CONTROL (4.1).
// Garantiza límite de 8 s, máximo 2 MB, selección MIME compatible (iOS/Android/Desktop) y liberación de pistas.

import { APP_CONFIG } from "./config.js";

const CANDIDATE_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/ogg;codecs=opus",
  "audio/ogg"
];

export function selectSupportedMimeType() {
  if (typeof MediaRecorder === "undefined") return null;
  if (typeof MediaRecorder.isTypeSupported !== "function") return "";
  for (const mime of CANDIDATE_MIME_TYPES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // Probar siguiente MIME
    }
  }
  return "";
}

export class AudioManager {
  constructor({
    maxDurationMs = APP_CONFIG.MAX_AUDIO_DURATION_MS,
    minDurationMs = APP_CONFIG.MIN_AUDIO_DURATION_MS,
    maxBytes = APP_CONFIG.MAX_AUDIO_BYTES,
    onWaveform = () => {},
    onProgress = () => {},
    onStateChange = () => {}
  } = {}) {
    this.maxDurationMs = maxDurationMs;
    this.minDurationMs = minDurationMs;
    this.maxBytes = maxBytes;
    this.onWaveform = onWaveform;
    this.onProgress = onProgress;
    this.onStateChange = onStateChange;

    this.stream = null;
    this.recorder = null;
    this.audioContext = null;
    this.analyser = null;
    this.rafId = null;
    this.autoStopTimer = null;

    this.chunks = [];
    this.recording = false;
    this.cancelled = false;
    this.startedAtMs = 0;
    this.peakRms = 0;
    this.selectedMime = "";

    this._resolveStop = null;
    this._rejectStop = null;
  }

  static isSupported() {
    return Boolean(
      typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function" &&
      typeof MediaRecorder !== "undefined"
    );
  }

  isRecording() {
    return this.recording;
  }

  async startRecording() {
    if (this.recording) {
      throw new Error("Ya existe una grabación de audio en curso.");
    }
    if (!AudioManager.isSupported()) {
      const err = new Error("Este navegador no soporta captura de audio con MediaRecorder. Usa el texto de prueba.");
      err.code = "UNSUPPORTED";
      throw err;
    }

    const mime = selectSupportedMimeType();
    if (mime === null) {
      const err = new Error("No se encontró un formato de grabación compatible en este dispositivo.");
      err.code = "UNSUPPORTED_MIME";
      throw err;
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
    } catch (error) {
      const err = new Error(this.#friendlyMicError(error));
      err.code = error?.name || "MIC_ERROR";
      throw err;
    }

    this.stream = stream;
    this.chunks = [];
    this.cancelled = false;
    this.peakRms = 0;
    this.selectedMime = mime;

    try {
      const options = mime ? { mimeType: mime, audioBitsPerSecond: 64000 } : undefined;
      this.recorder = options ? new MediaRecorder(stream, options) : new MediaRecorder(stream);
    } catch {
      this.recorder = new MediaRecorder(stream);
    }

    this.selectedMime = this.recorder.mimeType || mime || "audio/webm";
    this.#setupWaveformAnalyser(stream);

    const capturePromise = new Promise((resolve, reject) => {
      this._resolveStop = resolve;
      this._rejectStop = reject;
    });

    this.recorder.addEventListener("dataavailable", event => {
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    });

    this.recorder.addEventListener("error", event => {
      const err = new Error(event?.error?.message || "Error durante la grabación de audio.");
      this.#cleanupResources();
      if (this._rejectStop) {
        const rejectFn = this._rejectStop;
        this._resolveStop = null;
        this._rejectStop = null;
        rejectFn(err);
      }
    });

    this.recorder.addEventListener("stop", () => {
      const durationMs = Math.max(0, Math.round(performance.now() - this.startedAtMs));
      const wasCancelled = this.cancelled;
      const mimeType = (this.recorder?.mimeType || this.selectedMime || "audio/webm").trim();
      const peakRms = this.peakRms;
      const blob = new Blob(this.chunks, { type: mimeType });

      this.#cleanupResources();

      const resolveFn = this._resolveStop;
      const rejectFn = this._rejectStop;
      this._resolveStop = null;
      this._rejectStop = null;

      if (wasCancelled) {
        resolveFn?.({ cancelled: true, blob: null, durationMs, mimeType, peakRms });
        return;
      }

      if (durationMs < this.minDurationMs || blob.size === 0) {
        const err = new Error("Audio demasiado corto o vacío. Mantén la grabación al menos 0.5 segundos.");
        err.code = "AUDIO_TOO_SHORT";
        rejectFn?.(err);
        return;
      }

      if (blob.size > this.maxBytes) {
        const err = new Error(`El audio excede el límite máximo de ${Math.round(this.maxBytes / (1024 * 1024))} MB.`);
        err.code = "AUDIO_TOO_LARGE";
        rejectFn?.(err);
        return;
      }

      resolveFn?.({
        cancelled: false,
        blob,
        sizeBytes: blob.size,
        durationMs,
        mimeType,
        peakRms,
        likelySilent: peakRms > 0 && peakRms < 0.008
      });
    });

    this.startedAtMs = performance.now();
    this.recording = true;
    this.recorder.start(250);
    this.onStateChange({ recording: true, mimeType: this.selectedMime });

    this.autoStopTimer = setTimeout(() => {
      if (this.recording) {
        this.stopRecording();
      }
    }, this.maxDurationMs);

    return capturePromise;
  }

  stopRecording() {
    if (!this.recording || !this.recorder) return;
    this.cancelled = false;
    try {
      if (this.recorder.state !== "inactive") {
        this.recorder.stop();
      }
    } catch {
      this.#cleanupResources();
    }
  }

  cancelRecording() {
    if (!this.recording && !this.stream) return;
    this.cancelled = true;
    try {
      if (this.recorder && this.recorder.state !== "inactive") {
        this.recorder.stop();
      } else {
        this.#cleanupResources();
      }
    } catch {
      this.#cleanupResources();
    }
  }

  #setupWaveformAnalyser(stream) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this.audioContext = new AudioCtx();
      const source = this.audioContext.createMediaStreamSource(stream);
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);

      const buffer = new Float32Array(this.analyser.fftSize);
      const tick = () => {
        if (!this.recording || !this.analyser) return;
        this.analyser.getFloatTimeDomainData(buffer);
        let sumSq = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          sumSq += buffer[i] * buffer[i];
        }
        const rms = Math.sqrt(sumSq / buffer.length);
        if (rms > this.peakRms) this.peakRms = rms;

        const elapsedMs = Math.min(this.maxDurationMs, Math.round(performance.now() - this.startedAtMs));
        this.onProgress(elapsedMs, this.maxDurationMs);
        this.onWaveform(buffer, rms);
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    } catch {
      // Continuar grabación aunque AudioContext falle en algún navegador móvil
    }
  }

  #cleanupResources() {
    this.recording = false;
    if (this.autoStopTimer) {
      clearTimeout(this.autoStopTimer);
      this.autoStopTimer = null;
    }
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignorar
        }
      }
      this.stream = null;
    }
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
      this.analyser = null;
    }
    this.recorder = null;
    this.chunks = [];
    this.onProgress(0, this.maxDurationMs);
    this.onWaveform(null, 0);
    this.onStateChange({ recording: false, mimeType: this.selectedMime });
  }

  #friendlyMicError(error) {
    const name = error?.name || "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return "Permiso de micrófono denegado. Habilítalo en el navegador o utiliza la entrada de texto de prueba.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No se detectó ningún micrófono disponible en este dispositivo. Utiliza la entrada de texto de prueba.";
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return "El micrófono está siendo utilizado por otra aplicación.";
    }
    return error?.message || "No se pudo iniciar el micrófono.";
  }
}
