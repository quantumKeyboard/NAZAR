"""Live frame-by-frame ingestion for remote devices (drone uplink / Laptop A simulator).

Receives JPEG frames over HTTP, saves them directly into `preflight/keyframes/NNNN.jpg`
while updating live `AssetRecord.progress`, builds a schema-valid `PreflightReport`, and
optionally creates + queues a reconstruction `JobRecord` automatically when the stream ends.
"""

import hashlib
import json
import os
import shutil
import struct
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from nazar_api.deps import DbDep, SettingsDep, UserDep
from nazar_api.jobs import append_event, snapshot
from nazar_api.models import AssetRecord, JobRecord, MissionRecord
from nazar_api.routes.missions import _owned_asset, to_asset, to_mission
from nazar_api.settings import Settings
from nazar_api.storage import PREFLIGHT_DIR, asset_dir, job_frames_dir, remove_tree
from nazar_contracts import (
    AUTO_MAX_FRAMES,
    FPS_DEFAULT,
    MAX_FRAMES,
    TERMINAL_STATUSES,
    AnalysisInfo,
    Asset,
    AssetKind,
    AssetStatus,
    ComputeTarget,
    EventType,
    FrameSeries,
    Job,
    JobStatus,
    Keyframe,
    KeyframeReason,
    Mission,
    PipelineMode,
    PreflightReport,
    PreflightSummary,
    PreflightWarning,
    VideoProbe,
    WarningSeverity,
)
from nazar_media.analyze import analyze_video
from nazar_media.ffmpeg import MediaError, tool
from nazar_media.keyframes import KeyframeSettings
from nazar_media.preflight import THUMB_HEIGHT, write_report

router = APIRouter(prefix="/api/ingest", tags=["ingest"])

INGEST_STORED_NAME = "drone_stream.frames"
META_FILENAME = "frames_meta.jsonl"


class IngestSessionCreate(BaseModel):
    mission_name: str = Field(default="Drone Uplink", min_length=1, max_length=120)
    expected_frames: int | None = Field(default=None, ge=1, le=500)
    fps: float = Field(default=FPS_DEFAULT, ge=0.1, le=10.0)
    source_name: str = Field(default="drone-uplink.jpg", min_length=1, max_length=255)


class IngestSessionCreated(BaseModel):
    mission: Mission
    asset: Asset


class IngestFrameAck(BaseModel):
    asset: Asset
    frame_number: int
    bytes_received: int
    width: int
    height: int


class IngestCompleteRequest(BaseModel):
    auto_start: bool = True
    pipeline: PipelineMode = PipelineMode.STANDARD
    compute: ComputeTarget = ComputeTarget.LOCAL
    fps: float | None = Field(default=None, ge=0.25, le=4.0)


class IngestCompleteResponse(BaseModel):
    mission: Mission
    asset: Asset
    job: Job | None = None


def _jpeg_dimensions(data: bytes) -> tuple[int, int]:
    """Read pixel (width, height) from a JPEG SOF marker without decoding the image."""
    if len(data) < 4 or data[:2] != b"\xff\xd8":
        return (1280, 720)
    pos = 2
    n = len(data)
    while pos + 4 <= n:
        if data[pos] != 0xFF:
            pos += 1
            continue
        while pos < n and data[pos] == 0xFF:
            pos += 1
        if pos >= n:
            break
        marker = data[pos]
        pos += 1
        if marker in (0xD8, 0xD9, 0x01) or 0xD0 <= marker <= 0xD7:
            continue
        if pos + 2 > n:
            break
        seg_len = struct.unpack(">H", data[pos : pos + 2])[0]
        if seg_len < 2 or pos + seg_len > n:
            break
        # SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        if marker in (
            0xC0,
            0xC1,
            0xC2,
            0xC3,
            0xC5,
            0xC6,
            0xC7,
            0xC9,
            0xCA,
            0xCB,
            0xCD,
            0xCE,
            0xCF,
        ):
            if seg_len >= 7:
                h, w = struct.unpack(">HH", data[pos + 3 : pos + 7])
                if w > 0 and h > 0:
                    return (w, h)
            break
        pos += seg_len
    return (1280, 720)


def _generate_thumbnails(keyframes_dir: Path, thumbs_dir: Path, count: int) -> None:
    """Create 180px-tall thumbnails for the UI keyframe strip, falling back to copying."""
    thumbs_dir.mkdir(parents=True, exist_ok=True)
    try:
        cmd = [
            tool("ffmpeg"),
            "-v",
            "error",
            "-nostdin",
            "-y",
            "-i",
            str(keyframes_dir / "%04d.jpg"),
            "-vf",
            f"scale=-2:{THUMB_HEIGHT}:flags=area",
            "-q:v",
            "5",
            str(thumbs_dir / "%04d.jpg"),
        ]
        res = subprocess.run(cmd, capture_output=True, timeout=60, check=False)  # noqa: S603
        if res.returncode == 0 and len(list(thumbs_dir.glob("*.jpg"))) == count:
            return
    except (OSError, subprocess.SubprocessError):
        pass
    for idx in range(1, count + 1):
        src = keyframes_dir / f"{idx:04d}.jpg"
        dst = thumbs_dir / f"{idx:04d}.jpg"
        if src.is_file() and not dst.is_file():
            shutil.copy2(src, dst)


def _read_meta(meta_path: Path) -> list[dict[str, Any]]:
    if not meta_path.is_file():
        return []
    entries: list[dict[str, Any]] = []
    for line in meta_path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            entries.append(json.loads(line))
    return entries


def _build_preflight_report(
    asset: AssetRecord,
    preflight_dir: Path,
    meta: list[dict[str, Any]],
    source_sha256: str,
) -> PreflightReport:
    n = len(meta)
    width = int(meta[0].get("width", 1280))
    height = int(meta[0].get("height", 720))
    times = [float(item.get("t", idx)) for idx, item in enumerate(meta)]
    duration_s = max(float(times[-1] - times[0]) if n > 1 else 0.0, float(n))
    avg_fps = round(n / max(duration_s, 0.1), 3)

    sharpness: list[float] = []
    brightness: list[float] = []
    change: list[float] = []
    motion_px: list[float] = []
    a_w, a_h = width, height

    try:
        metrics, (a_w, a_h) = analyze_video(
            preflight_dir / "keyframes" / "%04d.jpg",
            (width, height),
        )
        if len(metrics) == n:
            sharpness = metrics.sharpness
            brightness = metrics.brightness
            change = metrics.change
            motion_px = metrics.motion_px
    except (MediaError, OSError, subprocess.SubprocessError):
        pass

    if len(sharpness) != n:
        sharpness = [100.0] * n
        brightness = [0.5] * n
        change = [0.0 if i == 0 else 0.05 for i in range(n)]
        motion_px = [0.0 if i == 0 else 4.0 for i in range(n)]

    median_sharp = round(sorted(sharpness)[n // 2], 3) if sharpness else 100.0
    keyframes = [
        Keyframe(
            index=int(item.get("index", idx)),
            t=float(item.get("t", idx)),
            reason=(
                KeyframeReason.START
                if idx == 0
                else KeyframeReason.END
                if idx == n - 1
                else KeyframeReason.SAMPLED
            ),
            quality=round(min(1.0, sharpness[idx] / max(1.5 * median_sharp, 1e-6)), 4),
            image=idx + 1,
        )
        for idx, item in enumerate(meta)
    ]

    warnings: list[PreflightWarning] = [
        PreflightWarning(
            code="live_frame_ingest",
            severity=WarningSeverity.INFO,
            message="Received directly as streamed drone keyframes over network uplink.",
        ),
        PreflightWarning(
            code="no_telemetry",
            severity=WarningSeverity.INFO,
            message=(
                "No telemetry: the reconstruction will be in a local frame with unknown scale."
            ),
        ),
    ]
    if n < 8:
        warnings.append(
            PreflightWarning(
                code="few_keyframes",
                severity=WarningSeverity.WARNING,
                message=(
                    f"Only {n} keyframes were streamed. Reconstruction may be sparse or incomplete."
                ),
            )
        )

    return PreflightReport(
        asset_id=asset.id,
        source_sha256=source_sha256,
        generated_at=datetime.now(UTC),
        probe=VideoProbe(
            container="image2,jpeg_stream",
            codec="mjpeg",
            pix_fmt="yuvj420p",
            width=width,
            height=height,
            display_width=width,
            display_height=height,
            rotation_deg=0,
            duration_s=round(duration_s, 3),
            frame_count=n,
            nominal_fps=avg_fps,
            average_fps=avg_fps,
            variable_frame_rate=False,
            bit_rate=None,
            has_audio=False,
        ),
        analysis=AnalysisInfo(
            width=a_w,
            height=a_h,
            frames_decoded=n,
            decode_errors=0,
            timestamps="stream",
            processing_s=0.1,
        ),
        summary=PreflightSummary(
            usable_frames=n,
            blurry_frames=0,
            dark_frames=0,
            overexposed_frames=0,
            duplicate_frames=0,
            median_sharpness=median_sharp,
            viewpoint_change=round(max(0.2, 0.05 * n), 3),
        ),
        keyframes=keyframes,
        warnings=warnings,
        telemetry_present=False,
        settings=KeyframeSettings().as_dict(),
        series=FrameSeries(
            index=list(range(n)),
            t=times,
            sharpness=sharpness,
            brightness=brightness,
            change=change,
            motion_px=motion_px,
            flags=[[] for _ in range(n)],
        ),
    )


def stage_ingested_frames(
    settings: Settings,
    preflight_dir: Path,
    job: JobRecord,
    compute: ComputeTarget,
    fps_requested: float | None,
) -> None:
    """Copy preflight keyframes directly into `job_frames_dir` for the worker."""
    report = PreflightReport.model_validate_json(
        (preflight_dir / "preflight.json").read_text(encoding="utf-8")
    )
    cap = min(
        MAX_FRAMES[compute],
        AUTO_MAX_FRAMES[compute] if fps_requested is None else MAX_FRAMES[compute],
    )
    selected = report.keyframes[:cap]
    clamped = len(report.keyframes) > cap

    out_dir = job_frames_dir(settings, job.id)
    remove_tree(out_dir)
    keyframes_out = out_dir / "keyframes"
    keyframes_out.mkdir(parents=True, exist_ok=True)
    remapped: list[Keyframe] = []
    for new_img, kf in enumerate(selected, start=1):
        src = preflight_dir / "keyframes" / f"{kf.image:04d}.jpg"
        shutil.copy2(src, keyframes_out / f"{new_img:04d}.jpg")
        remapped.append(kf.model_copy(update={"image": new_img}))

    sampled_report = report.model_copy(update={"keyframes": remapped})
    write_report(sampled_report, out_dir)
    duration = max(report.probe.duration_s, 0.1)
    job.frame_count = len(remapped)
    job.fps_effective = round(len(remapped) / duration, 3)
    job.frames_clamped = clamped


@router.post("/sessions", response_model=IngestSessionCreated, status_code=status.HTTP_201_CREATED)
def create_ingest_session(
    body: IngestSessionCreate, user: UserDep, db: DbDep, settings: SettingsDep
) -> IngestSessionCreated:
    """Create a mission + uploading asset ready to receive live JPEG frames."""
    name = body.mission_name.strip() or "Drone Uplink"
    mission = MissionRecord(owner_id=user.id, name=name[:120])
    db.add(mission)
    db.flush()

    asset = AssetRecord(
        mission_id=mission.id,
        kind=AssetKind.VIDEO.value,
        filename=Path(body.source_name).name[:255],
        stored_name=INGEST_STORED_NAME,
        byte_size=0,
        received_bytes=0,
        status=AssetStatus.UPLOADING.value,
        progress={
            "phase": "receiving_frames",
            "completed": 0,
            "total": body.expected_frames,
        },
    )
    db.add(asset)
    db.commit()
    db.refresh(mission)
    db.refresh(asset)

    preflight_dir = asset_dir(settings, mission.id, asset.id) / PREFLIGHT_DIR
    (preflight_dir / "keyframes").mkdir(parents=True, exist_ok=True)
    (preflight_dir / "thumbs").mkdir(parents=True, exist_ok=True)
    return IngestSessionCreated(mission=to_mission(db, mission), asset=to_asset(asset))


@router.post("/sessions/{asset_id}/frames", response_model=IngestFrameAck)
async def push_ingest_frame(
    asset_id: str,
    request: Request,
    user: UserDep,
    db: DbDep,
    settings: SettingsDep,
    t: float = Query(0.0, ge=0.0),
    frame_index: int | None = Query(None, ge=0),
) -> IngestFrameAck:
    """Receive one JPEG frame from Laptop A / drone and update live mission progress."""
    row = _owned_asset(db, user, asset_id)
    if row.status != AssetStatus.UPLOADING.value:
        raise HTTPException(status.HTTP_409_CONFLICT, "This frame stream is already closed.")

    data = await request.body()
    max_chunk = settings.upload_chunk_max_mb * 1024 * 1024
    if not data or len(data) > max_chunk:
        raise HTTPException(
            status.HTTP_413_CONTENT_TOO_LARGE,
            "Frame is empty or exceeds the chunk limit.",
        )
    if data[:2] != b"\xff\xd8":
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "Frame payload must be a JPEG image.",
        )

    preflight_dir = asset_dir(settings, row.mission_id, row.id) / PREFLIGHT_DIR
    keyframes_dir = preflight_dir / "keyframes"
    keyframes_dir.mkdir(parents=True, exist_ok=True)
    meta_path = preflight_dir / META_FILENAME

    meta = _read_meta(meta_path)
    frame_number = len(meta) + 1
    if frame_number > 500:
        raise HTTPException(status.HTTP_409_CONFLICT, "Frame limit reached for this session.")

    width, height = _jpeg_dimensions(data)
    target = keyframes_dir / f"{frame_number:04d}.jpg"
    tmp = target.with_suffix(".jpg.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, target)

    entry = {
        "image": frame_number,
        "index": frame_index if frame_index is not None else (frame_number - 1) * 30,
        "t": round(t, 4),
        "width": width,
        "height": height,
        "bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }
    with meta_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry) + "\n")

    row.received_bytes += len(data)
    row.byte_size = row.received_bytes
    expected = (row.progress or {}).get("total")
    row.progress = {
        "phase": "receiving_frames",
        "completed": frame_number,
        "total": max(int(expected), frame_number) if isinstance(expected, int) else None,
    }
    db.commit()
    db.refresh(row)

    return IngestFrameAck(
        asset=to_asset(row),
        frame_number=frame_number,
        bytes_received=len(data),
        width=width,
        height=height,
    )


def _complete_auto_job(
    db: Session,
    settings: Settings,
    mission: MissionRecord,
    asset: AssetRecord,
    preflight_dir: Path,
    body: IngestCompleteRequest,
) -> JobRecord:
    active = db.scalars(
        select(JobRecord.id).where(
            JobRecord.mission_id == mission.id,
            JobRecord.status.not_in([s.value for s in TERMINAL_STATUSES]),
        )
    ).first()
    if active is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "This mission already has a running job.")

    job = JobRecord(
        mission_id=mission.id,
        video_asset_id=asset.id,
        telemetry_asset_id=None,
        pipeline=body.pipeline.value,
        compute=body.compute.value,
        fps=body.fps if body.fps is not None else FPS_DEFAULT,
        fps_auto=body.fps is None,
        status=JobStatus.CREATED.value,
        attempt=1,
        last_seq=0,
    )
    db.add(job)
    db.flush()
    if body.pipeline is PipelineMode.STANDARD:
        stage_ingested_frames(settings, preflight_dir, job, body.compute, body.fps)
    append_event(
        db,
        job,
        EventType.JOB_CREATED,
        data={"mission_id": mission.id, "test_pipeline": body.pipeline == PipelineMode.TEST},
    )
    append_event(
        db, job, EventType.JOB_QUEUED, data={"attempt": 1, "reason": "Waiting for a worker."}
    )
    return job


@router.post("/sessions/{asset_id}/complete", response_model=IngestCompleteResponse)
def complete_ingest_session(
    asset_id: str,
    body: IngestCompleteRequest,
    user: UserDep,
    db: DbDep,
    settings: SettingsDep,
) -> IngestCompleteResponse:
    """Finalise streamed frames into a PreflightReport and optionally queue reconstruction."""
    row = _owned_asset(db, user, asset_id)
    if row.status != AssetStatus.UPLOADING.value:
        raise HTTPException(status.HTTP_409_CONFLICT, "This frame stream is already finalised.")

    mission = db.get(MissionRecord, row.mission_id)
    assert mission is not None
    preflight_dir = asset_dir(settings, row.mission_id, row.id) / PREFLIGHT_DIR
    meta = _read_meta(preflight_dir / META_FILENAME)
    min_frames = 1 if body.pipeline is PipelineMode.TEST else 3
    if len(meta) < min_frames:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"Received {len(meta)} frame(s); at least {min_frames} are required.",
        )

    _generate_thumbnails(preflight_dir / "keyframes", preflight_dir / "thumbs", len(meta))
    digest = hashlib.sha256(
        "".join(str(m.get("sha256", "")) for m in meta).encode("utf-8")
    ).hexdigest()
    report = _build_preflight_report(row, preflight_dir, meta, digest)
    write_report(report, preflight_dir)

    row.sha256 = digest
    row.status = AssetStatus.READY.value
    row.progress = None
    row.error = None
    db.flush()

    job_out: Job | None = None
    if body.auto_start:
        job_row = _complete_auto_job(db, settings, mission, row, preflight_dir, body)
        db.commit()
        job_out = snapshot(db, job_row)
    else:
        db.commit()

    db.refresh(mission)
    db.refresh(row)
    return IngestCompleteResponse(
        mission=to_mission(db, mission),
        asset=to_asset(row),
        job=job_out,
    )
