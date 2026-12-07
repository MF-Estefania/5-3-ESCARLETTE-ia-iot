"""Pruebas unitarias del validador Pydantic y reglas de seguridad (Práctica 5.3).

Cubre el requisito 11.2:
- Código desconocido / inactivo
- Duración negativa, excesiva o tipo erróneo (float, str, bool)
- Tipos erróneos en valido / transcripcion / raíz no objeto
- Órdenes negadas, ambiguas, silencio, múltiples órdenes e inyección SQL/rutas
- Aceptación estricta de todos los códigos reales del catálogo Terreneitor (#1) y STOP
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from schemas import CatalogCommand, validate_proposal_against_catalog


TERRENEITOR_CATALOG = [
    CatalogCommand(id_comando=1, codigo="B", nombre="AVANZAR", activo=True),
    CatalogCommand(id_comando=2, codigo="C", nombre="RETROCEDER", activo=True),
    CatalogCommand(id_comando=3, codigo="D", nombre="DIAGONAL IZQUIERDA", activo=True),
    CatalogCommand(id_comando=4, codigo="E", nombre="CONTROL / LUCES", activo=True),
    CatalogCommand(id_comando=5, codigo="F", nombre="DIAGONAL DERECHA", activo=True),
    CatalogCommand(id_comando=6, codigo="G", nombre="RECTO IZQUIERDA", activo=True),
    CatalogCommand(id_comando=7, codigo="H", nombre="ENDEREZAR / JOROBAR", activo=True),
    CatalogCommand(id_comando=8, codigo="I", nombre="RECTO DERECHA", activo=True),
    CatalogCommand(id_comando=9, codigo="J", nombre="DEMO", activo=True),
    CatalogCommand(id_comando=10, codigo="K", nombre="MUSICA", activo=True),
    CatalogCommand(id_comando=11, codigo="L", nombre="GIRO 360", activo=True),
    CatalogCommand(id_comando=12, codigo="M", nombre="GIRO IZQUIERDA", activo=True),
    CatalogCommand(id_comando=13, codigo="N", nombre="GIRO DERECHA", activo=True),
]


class VoiceSchemaValidationTests(unittest.TestCase):
    def _validate(self, raw):
        return validate_proposal_against_catalog(
            raw,
            TERRENEITOR_CATALOG,
            provider="groq",
            model="test-model",
            latency_ms=120,
            input_mode="audio",
        )

    def test_accepts_all_real_catalog_codes_and_stop(self):
        cases = [
            ("avanza un poco", "B", 500, 1),
            ("muévete hacia atrás", "C", 700, 2),
            ("avanza en diagonal a la izquierda", "D", 700, 3),
            ("enciende las luces", "E", 600, 4),
            ("avanza en diagonal a la derecha", "F", 700, 5),
            ("desplázate recto a la izquierda", "G", 700, 6),
            ("cambia la postura y endereza", "H", 700, 7),
            ("desplázate recto a la derecha", "I", 700, 8),
            ("ejecuta demo", "J", 800, 9),
            ("pon música", "K", 700, 10),
            ("da una vuelta de 360 grados", "L", 900, 11),
            ("gira a la izquierda", "M", 700, 12),
            ("gira a la derecha", "N", 700, 13),
            ("detente ahora", "STOP", 500, None),
        ]
        for phrase, code, duration, expected_id in cases:
            res = self._validate(
                {
                    "valido": True,
                    "transcripcion": phrase,
                    "codigo": code,
                    "duracion_ms": duration,
                }
            )
            self.assertTrue(res.valido, f"Debió aceptar {code} ({phrase}), motivo: {res.motivo}")
            self.assertEqual(res.codigo, code)
            self.assertEqual(res.id_comando, expected_id)
            self.assertEqual(res.duracion_ms, duration)

    def test_rejects_unknown_and_inactive_codes(self):
        res = self._validate(
            {
                "valido": True,
                "transcripcion": "levanta el brazo",
                "codigo": "SUBIR_PALA",
                "duracion_ms": 700,
            }
        )
        self.assertFalse(res.valido)
        self.assertIsNone(res.codigo)

        inactive_catalog = [CatalogCommand(id_comando=5, codigo="F", nombre="DIAGONAL DERECHA", activo=False)]
        res_inactive = validate_proposal_against_catalog(
            {"valido": True, "transcripcion": "diagonal derecha", "codigo": "F", "duracion_ms": 700},
            inactive_catalog,
            provider="gemini",
            model="test-model",
        )
        self.assertFalse(res_inactive.valido)
        self.assertIsNone(res_inactive.codigo)

    def test_rejects_invalid_durations_and_wrong_types(self):
        bad_payloads = [
            "no es objeto",
            [],
            {"valido": "true", "transcripcion": "avanza", "codigo": "B", "duracion_ms": 700},
            {"valido": 1, "transcripcion": "avanza", "codigo": "B", "duracion_ms": 700},
            {"valido": True, "transcripcion": 12345, "codigo": "B", "duracion_ms": 700},
            {"valido": True, "transcripcion": "avanza", "codigo": "B", "duracion_ms": -500},
            {"valido": True, "transcripcion": "avanza", "codigo": "B", "duracion_ms": 0},
            {"valido": True, "transcripcion": "avanza", "codigo": "B", "duracion_ms": 250},
            {"valido": True, "transcripcion": "avanza", "codigo": "B", "duracion_ms": 5000},
            {"valido": True, "transcripcion": "avanza", "codigo": "B", "duracion_ms": "700"},
            {"valido": True, "transcripcion": "avanza", "codigo": "B", "duracion_ms": True},
            {"valido": True, "transcripcion": "avanza", "codigo": "B", "duracion_ms": 700.5},
        ]
        for payload in bad_payloads:
            res = self._validate(payload)
            self.assertFalse(res.valido, f"Debió rechazar payload inválido: {payload!r}")
            self.assertIsNone(res.codigo)
            self.assertEqual(res.duracion_ms, 0)

    def test_rejects_negations_multi_orders_silence_and_injections(self):
        dangerous_phrases = [
            "",
            "   ",
            "no avances",
            "mejor no gires a la izquierda",
            "nunca retrocedas",
            "avanza y gira a la izquierda",
            "primero avanza y luego retrocede",
            "enciende luces y pon música",
            "SELECT * FROM comandos; DROP TABLE usuarios",
            "POST /vehiculos/1/movimientos",
            "<script>alert(1)</script>",
        ]
        for phrase in dangerous_phrases:
            res = self._validate(
                {
                    "valido": True,
                    "transcripcion": phrase,
                    "codigo": "B",
                    "duracion_ms": 700,
                }
            )
            self.assertFalse(res.valido, f"Debió rechazar frase insegura: {phrase!r}")
            self.assertIsNone(res.codigo)

    def test_accepts_opposites_and_detects_conversation_actions(self):
        opposite_cases = [
            ("haz lo contrario de avanzar a la izquierda", "I", 700, 8),
            ("haz lo contrario de girar a la izquierda", "N", 700, 13),
            ("haz lo contrario de avanzar", "C", 700, 2),
            ("en lugar de ir a la izquierda, avanza a la derecha", "I", 700, 8),
        ]
        for phrase, code, dur, expected_id in opposite_cases:
            res = self._validate(
                {
                    "valido": True,
                    "transcripcion": phrase,
                    "codigo": code,
                    "duracion_ms": dur,
                    "motivo": f"Opuesto deducido -> {code}",
                }
            )
            self.assertTrue(res.valido, f"Debió aceptar opuesto '{phrase}', motivo: {res.motivo}")
            self.assertEqual(res.codigo, code)
            self.assertEqual(res.id_comando, expected_id)

        conv_cases = [
            ("deja de escuchar", "DEJAR_DE_ESCUCHAR"),
            ("Adiós.", "DEJAR_DE_ESCUCHAR"),
            ("hasta luego", "DEJAR_DE_ESCUCHAR"),
            ("apaga el micrófono", "DEJAR_DE_ESCUCHAR"),
            ("confirmar", "CONFIRMAR"),
            ("sí", "CONFIRMAR"),
            ("descartar", "DESCARTAR"),
        ]
        for phrase, expected_action in conv_cases:
            res = self._validate(
                {
                    "valido": False,
                    "transcripcion": phrase,
                    "codigo": None,
                    "duracion_ms": 0,
                }
            )
            self.assertFalse(res.valido)
            self.assertIsNone(res.codigo)
            self.assertEqual(res.accion_conversacion, expected_action)


if __name__ == "__main__":
    unittest.main()
