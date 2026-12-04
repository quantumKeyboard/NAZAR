# ruff: noqa: F811
"""Live frame-by-frame ingestion tests (drone uplink -> preflight -> auto-queued job)."""

import json
import struct
from pathlib import Path

from fastapi.testclient import TestClient
from test_jobs import TOKEN, app_client, worker_client  # noqa: F401 - fixture re-export

from nazar_api.storage import PREFLIGHT_DIR, asset_dir, job_frames_dir
from nazar_contracts import PipelineMode, PreflightReport
from nazar_worker.runner import run_loop


def _fake_jpeg(width: int = 640, height: int = 360) -> bytes:
    """Minimal JPEG SOI + SOF0 marker + EOI so dimension parsing exercises real SOF0 bytes."""
    sof0_payload = (
        struct.pack(">BHHB", 8, height, width, 3) + b"\x01\x11\x00\x02\x11\x00\x03\x11\x00"
    )
    sof0 = b"\xff\xc0" + struct.pack(">H", len(sof0_payload) + 2) + sof0_payload
    return b"\xff\xd8" + sof0 + b"\xff\xd9"


def test_ingest_rejects_non_jpeg_and_too_few_frames(app_client: TestClient) -> None:
    created = app_client.post(
        "/api/ingest/sessions",
        json={"mission_name": "Bad Frame Test", "expected_frames": 3, "fps": 1.0},
    )
    assert created.status_code == 201, created.text
    asset_id = created.json()["asset"]["id"]

    bad = app_client.post(
        f"/api/ingest/sessions/{asset_id}/frames?t=0.0",
        content=b"not a jpeg",
        headers={"Content-Type": "image/jpeg"},
    )
    assert bad.status_code == 422

    # Send 2 valid frames (below the 3-frame minimum for standard reconstruction).
    for i in range(2):
        ok = app_client.post(
            f"/api/ingest/sessions/{asset_id}/frames?t={i}.0",
            content=_fake_jpeg(),
            headers={"Content-Type": "image/jpeg"},
        )
        assert ok.status_code == 200

    too_few = app_client.post(
        f"/api/ingest/sessions/{asset_id}/complete",
        json={"auto_start": True, "pipeline": "standard", "compute": "local", "fps": 1.0},
    )
    assert too_few.status_code == 422


def test_ingest_streams_frames_builds_preflight_and_auto_queues_job(
    app_client: TestClient,
) -> None:
    created = app_client.post(
        "/api/ingest/sessions",
        json={
            "mission_name": "North Ridge Flight",
            "expected_frames": 4,
            "fps": 1.0,
            "source_name": "ridge.mp4",
        },
    )
    assert created.status_code == 201
    mission = created.json()["mission"]
    asset_id = created.json()["asset"]["id"]
    assert created.json()["asset"]["progress"] == {
        "phase": "receiving_frames",
        "completed": 0,
        "total": 4,
    }

    for idx in range(4):
        ack = app_client.post(
            f"/api/ingest/sessions/{asset_id}/frames?t={idx * 1.0}&frame_index={idx * 30}",
            content=_fake_jpeg(1280, 720),
            headers={"Content-Type": "image/jpeg"},
        )
        assert ack.status_code == 200, ack.text
        body = ack.json()
        assert body["frame_number"] == idx + 1
        assert body["width"] == 1280
        assert body["height"] == 720
        assert body["asset"]["progress"]["completed"] == idx + 1

    done = app_client.post(
        f"/api/ingest/sessions/{asset_id}/complete",
        json={"auto_start": True, "pipeline": "test", "compute": "local", "fps": 1.0},
    )
    assert done.status_code == 200, done.text
    payload = done.json()
    assert payload["asset"]["status"] == "ready"
    assert payload["job"] is not None
    assert payload["job"]["status"] == "queued"

    # Verify generated preflight.json validates against the contract schema.
    settings = app_client.app.state.settings  # type: ignore[attr-defined]
    preflight_path = asset_dir(settings, mission["id"], asset_id) / PREFLIGHT_DIR / "preflight.json"
    report = PreflightReport.model_validate_json(preflight_path.read_text(encoding="utf-8"))
    assert len(report.keyframes) == 4
    assert report.probe.display_width == 1280
    assert report.probe.display_height == 720

    # Verify the worker can execute the auto-queued job end-to-end.
    run_loop(worker_client(app_client), "w-ingest", [PipelineMode.TEST], once=True)
    final_job = app_client.get(f"/api/jobs/{payload['job']['id']}").json()
    assert final_job["status"] == "completed"


def test_ingest_standard_stages_job_frames_dir_and_allows_manual_rerun(
    app_client: TestClient,
) -> None:
    created = app_client.post(
        "/api/ingest/sessions",
        json={"mission_name": "Standard Staging", "expected_frames": 3, "fps": 1.0},
    )
    mission_id = created.json()["mission"]["id"]
    asset_id = created.json()["asset"]["id"]

    for idx in range(3):
        res = app_client.post(
            f"/api/ingest/sessions/{asset_id}/frames?t={idx}.0",
            content=_fake_jpeg(800, 600),
            headers={"Content-Type": "image/jpeg"},
        )
        assert res.status_code == 200

    done = app_client.post(
        f"/api/ingest/sessions/{asset_id}/complete",
        json={"auto_start": True, "pipeline": "standard", "compute": "local", "fps": 1.0},
    )
    assert done.status_code == 200, done.text
    job_id = done.json()["job"]["id"]

    settings = app_client.app.state.settings  # type: ignore[attr-defined]
    staged = job_frames_dir(settings, job_id)
    assert (staged / "preflight.json").is_file()
    assert len(list((staged / "keyframes").glob("*.jpg"))) == 3
    staged_report = json.loads((staged / "preflight.json").read_text(encoding="utf-8"))
    assert len(staged_report["keyframes"]) == 3

    # Cancel first job and verify manual re-create on a frame-ingested mission works too.
    assert app_client.post(f"/api/jobs/{job_id}/cancel").status_code == 200
    rerun = app_client.post(
        f"/api/missions/{mission_id}/jobs",
        json={"pipeline": "standard", "compute": "local", "fps": 1.0},
    )
    assert rerun.status_code == 201, rerun.text
    assert rerun.json()["sampling"]["frames"] == 3


def test_ingest_requires_auth(tmp_path: Path) -> None:
    from conftest import HEADERS, make_settings

    from nazar_api.main import create_app

    with TestClient(create_app(make_settings(tmp_path, worker_token=TOKEN)), headers=HEADERS) as c:
        res = c.post("/api/ingest/sessions", json={"mission_name": "Anon"})
        assert res.status_code == 401
