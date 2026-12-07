// Pruebas unitarias ES6 para CommandController (Práctica 5.3 — SCARLETTE VOZ · IA)
// Verifica validación sintética de JSON, catálogo real, confirmación explícita,
// STOP directo sin IA, desarme ante fallos (429/WSS) y descarte de respuestas tardías.

import { CommandController, VOICE_STATES } from "../js/command-controller.js";

const SAMPLE_CATALOG = [
  { id_comando: 1, codigo: "B", nombre: "AVANZAR", activo: true },
  { id_comando: 2, codigo: "C", nombre: "RETROCEDER", activo: true },
  { id_comando: 3, codigo: "D", nombre: "DIAGONAL IZQUIERDA", activo: true },
  { id_comando: 4, codigo: "E", nombre: "CONTROL / LUCES", activo: true },
  { id_comando: 5, codigo: "F", nombre: "DIAGONAL DERECHA", activo: true },
  { id_comando: 6, codigo: "G", nombre: "RECTO IZQUIERDA", activo: true },
  { id_comando: 7, codigo: "H", nombre: "ENDEREZAR / JOROBAR", activo: true },
  { id_comando: 8, codigo: "I", nombre: "RECTO DERECHA", activo: true },
  { id_comando: 9, codigo: "J", nombre: "DEMO", activo: true },
  { id_comando: 10, codigo: "K", nombre: "MUSICA", activo: true },
  { id_comando: 11, codigo: "L", nombre: "GIRO 360", activo: true },
  { id_comando: 12, codigo: "M", nombre: "GIRO IZQUIERDA", activo: true },
  { id_comando: 13, codigo: "N", nombre: "GIRO DERECHA", activo: true }
];

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

export async function runAllVoiceTests() {
  const results = [];

  async function test(name, fn) {
    try {
      await fn();
      results.push({ name, passed: true, detail: "OK" });
    } catch (err) {
      results.push({ name, passed: false, detail: err?.message || String(err) });
    }
  }

  await test("1. Rechaza JSON sintético inválido (código desconocido, duración negativa/excesiva, tipos erróneos, SQL)", () => {
    const sent = [];
    const ctrl = new CommandController({
      localMode: false,
      adapter: {
        sendMovement: async id => {
          sent.push(id);
          return { status: 201, data: { id_movimiento: 1 } };
        },
        stopVehicle: async () => ({ status: 200, data: {} })
      }
    });
    ctrl.actualizarCatalogo(SAMPLE_CATALOG);

    const badCases = [
      null,
      { valido: "true", transcripcion: "avanza", codigo: "B", duracion_ms: 700 },
      { valido: true, transcripcion: "sube pala", codigo: "SUBIR_PALA", duracion_ms: 700 },
      { valido: true, transcripcion: "avanza", codigo: "B", duracion_ms: -200 },
      { valido: true, transcripcion: "avanza", codigo: "B", duracion_ms: 3500 },
      { valido: true, transcripcion: "avanza", codigo: "B", duracion_ms: "700" },
      { valido: true, transcripcion: "SELECT * FROM comandos", codigo: "B", duracion_ms: 700 }
    ];

    for (const bad of badCases) {
      const res = ctrl.recibirPropuesta(bad);
      assert(!res.accepted, `Debió rechazar caso inválido: ${JSON.stringify(bad)}`);
      assert(ctrl.activeProposal === null, "No debe quedar ninguna propuesta activa");
    }
    assert(sent.length === 0, "Ningún JSON inválido debe disparar comandos REST");
  });

  await test("2. Rechaza negaciones, silencio, ambigüedad y órdenes múltiples", () => {
    const ctrl = new CommandController({ localMode: false });
    ctrl.actualizarCatalogo(SAMPLE_CATALOG);

    const rejectedPhrases = [
      "",
      "no avances",
      "mejor no gires a la derecha",
      "avanza y gira a la izquierda",
      "primero avanza y luego retrocede",
      "enciende las luces y pon música"
    ];

    for (const phrase of rejectedPhrases) {
      const res = ctrl.recibirPropuesta({
        valido: true,
        transcripcion: phrase,
        codigo: "B",
        duracion_ms: 700
      });
      assert(!res.accepted, `Debió rechazar frase: "${phrase}"`);
    }
  });

  await test("3. La IA solo propone: exige confirmación explícita y envía 1 orden por confirmación", async () => {
    const sent = [];
    const ctrl = new CommandController({
      localMode: false,
      adapter: {
        sendMovement: async id => {
          sent.push(id);
          return { status: 201, latencyMs: 42, data: { id_movimiento: 501 } };
        },
        stopVehicle: async () => ({ status: 200, latencyMs: 25, data: {} })
      }
    });
    ctrl.actualizarCatalogo(SAMPLE_CATALOG);
    ctrl.habilitarControl({ apiReady: true, wsReady: true, authenticated: true, catalogReady: true });

    const r = ctrl.recibirPropuesta({
      valido: true,
      transcripcion: "avanza en diagonal a la derecha",
      codigo: "F",
      duracion_ms: 700
    });
    assert(r.accepted, "Debió aceptar propuesta válida para código F");
    assert(ctrl.state === VOICE_STATES.PROPOSAL, "Debe quedar en estado PROPUESTA");
    assert(sent.length === 0, "No debe enviar nada antes de la confirmación explícita");

    await ctrl.confirmarPropuesta({ apiReady: true, wsReady: true, authenticated: true });
    assert(sent.length === 1 && sent[0] === 5, "Debe enviar exactamente 1 movimiento con id_comando=5 (F)");
    assert(ctrl.activeProposal === null, "La propuesta debe consumirse tras confirmar");
  });

  await test("4. Modo local predeterminado nunca realiza tráfico REST real", async () => {
    let calls = 0;
    const ctrl = new CommandController({
      localMode: true,
      adapter: {
        sendMovement: async () => {
          calls += 1;
          return { status: 201, data: {} };
        },
        stopVehicle: async () => {
          calls += 1;
          return { status: 200, data: {} };
        }
      }
    });
    ctrl.actualizarCatalogo(SAMPLE_CATALOG);
    ctrl.recibirPropuesta({ valido: true, transcripcion: "pon música", codigo: "K", duracion_ms: 600 });
    const res = await ctrl.confirmarPropuesta({});
    assert(res.mode === "local", "Debe confirmar en modo local");
    await ctrl.ejecutarStopDirecto({ canReachRest: true });
    assert(calls === 0, "En modo local no deben ejecutarse llamadas REST");
  });

  await test("5. STOP directo sin IA cancela propuestas e ignora respuestas HTTP tardías", async () => {
    let resolveSlowMove;
    let stopCount = 0;
    const ctrl = new CommandController({
      localMode: false,
      adapter: {
        sendMovement: () =>
          new Promise(resolve => {
            resolveSlowMove = resolve;
          }),
        stopVehicle: async () => {
          stopCount += 1;
          return { status: 200, latencyMs: 18, data: {} };
        }
      }
    });
    ctrl.actualizarCatalogo(SAMPLE_CATALOG);
    ctrl.habilitarControl({ apiReady: true, wsReady: true, authenticated: true, catalogReady: true });

    ctrl.recibirPropuesta({ valido: true, transcripcion: "gira 360 grados", codigo: "L", duracion_ms: 800 });
    const confirmPromise = ctrl.confirmarPropuesta({ apiReady: true, wsReady: true, authenticated: true });

    await ctrl.ejecutarStopDirecto({ canReachRest: true, reason: "Prueba STOP" });
    assert(stopCount === 1, "STOP directo debe enviar POST /detener inmediatamente");

    resolveSlowMove({ status: 201, latencyMs: 900, data: { id_movimiento: 999 } });
    const lateResult = await confirmPromise;
    assert(lateResult.ignoredLateResponse === true, "La respuesta HTTP tardía tras STOP debe ignorarse");
    assert(ctrl.activeMovement === null, "No debe reactivar ningún movimiento tras STOP");
  });

  await test("6. Fallo de seguridad (429 / pérdida WSS) invalida propuesta, desarma y no reenvía", async () => {
    let stopCount = 0;
    let moveCount = 0;
    const ctrl = new CommandController({
      localMode: false,
      adapter: {
        sendMovement: async () => {
          moveCount += 1;
          return { status: 201, data: { id_movimiento: 77 } };
        },
        stopVehicle: async () => {
          stopCount += 1;
          return { status: 200, data: {} };
        }
      }
    });
    ctrl.actualizarCatalogo(SAMPLE_CATALOG);
    ctrl.habilitarControl({ apiReady: true, wsReady: true, authenticated: true, catalogReady: true });
    ctrl.recibirPropuesta({ valido: true, transcripcion: "avanza", codigo: "B", duracion_ms: 700 });
    await ctrl.confirmarPropuesta({ apiReady: true, wsReady: true, authenticated: true });

    ctrl.recibirPropuesta({ valido: true, transcripcion: "gira a la derecha", codigo: "N", duracion_ms: 700 });
    ctrl.manejarFalloOSeguridad("WSS desconectado / HTTP 429", { canReachRest: true, enterError: true });

    assert(!ctrl.armed, "Debe quedar desarmado");
    assert(ctrl.activeProposal === null, "Debe invalidar propuesta pendiente");
    assert(ctrl.state === VOICE_STATES.ERROR, "Debe pasar a estado ERROR");
    assert(stopCount === 1, "Debe intentar STOP una vez si había movimiento activo y REST accesible");
    assert(moveCount === 1, "No debe reenviar ninguna orden automáticamente");
  });

  await test("7. Acepta razonamiento de opuestos e indirectas sin romper el rechazo de negaciones puras", () => {
    const ctrl = new CommandController({ localMode: false });
    ctrl.actualizarCatalogo(SAMPLE_CATALOG);

    const opp = ctrl.recibirPropuesta({
      valido: true,
      transcripcion: "haz lo contrario de avanzar a la izquierda",
      codigo: "I",
      duracion_ms: 700,
      motivo: "Opuesto de avanzar a la izquierda -> RECTO DERECHA"
    });
    assert(opp.accepted && opp.proposal.codigo === "I" && opp.proposal.id_comando === 8, "Debió aceptar opuesto -> I (#8)");

    const neg = ctrl.recibirPropuesta({
      valido: true,
      transcripcion: "no avances",
      codigo: "B",
      duracion_ms: 700
    });
    assert(!neg.accepted, "Las negaciones puras siguen siendo rechazadas");
  });

  return results;
}
