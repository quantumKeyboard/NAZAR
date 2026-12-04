import type { ComputeTarget, Job } from '@nazar/contracts';
import { useEffect, useId, useRef, useState, type DragEvent } from 'react';
import { ApiError } from '../api/client';
import { ingest } from '../api/ingest';
import { jobs } from '../api/jobs';
import { assets, missions } from '../api/missions';
import { useApiStatus } from '../api/useApiStatus';
import { useSession } from '../api/useSession';
import { uploadFile } from '../lib/upload';
import { checkVideoFile, formatBytes, VIDEO_EXTENSIONS, type VideoCheck } from '../lib/videoFile';
import { ApiStatusBadge } from './ApiStatusBadge';
import { AuthCard } from './AuthCard';
import { Button, Card, Tag } from './ui';

const MAX_UPLOAD_BYTES = 2048 * 1024 * 1024;
const MAX_STREAM_FRAMES = 40;
const MAX_FRAME_LONG_SIDE = 1280;
const JPEG_QUALITY = 0.9;
const STREAM_PACE_MS = 180;

type SourceMode = 'video' | 'camera';

interface SentFrame {
  number: number;
  t: number;
  bytes: number;
  previewUrl: string;
}

interface LogEntry {
  id: number;
  time: string;
  text: string;
}

function defaultMissionName() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `Drone Uplink · ${hh}:${mm}`;
}

function nowStamp() {
  return new Date().toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function canvasToJpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Could not encode video frame as JPEG.'));
      },
      'image/jpeg',
      JPEG_QUALITY,
    );
  });
}

function drawScaledFrame(
  source: HTMLVideoElement,
  canvas: HTMLCanvasElement,
): { width: number; height: number } {
  const vw = source.videoWidth || 1280;
  const vh = source.videoHeight || 720;
  const scale = Math.min(1, MAX_FRAME_LONG_SIDE / Math.max(vw, vh));
  const width = Math.max(2, Math.round((vw * scale) / 2) * 2);
  const height = Math.max(2, Math.round((vh * scale) / 2) * 2);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable.');
  ctx.drawImage(source, 0, 0, width, height);
  return { width, height };
}

function seekVideo(video: HTMLVideoElement, timeSec: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const clamped = Math.min(Math.max(0, timeSec), Math.max(0, video.duration - 0.05));
    if (Math.abs(video.currentTime - clamped) < 0.01) {
      resolve();
      return;
    }
    const cleanup = () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Video frame seek failed.'));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
    video.currentTime = clamped;
  });
}

function loadVideoElement(file: File, signal: AbortSignal): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    const objectUrl = URL.createObjectURL(file);
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';

    const cleanup = () => {
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onReady = () => {
      cleanup();
      resolve(video);
    };
    const onError = () => {
      cleanup();
      URL.revokeObjectURL(objectUrl);
      reject(new Error('This browser could not decode the selected video file.'));
    };
    const onAbort = () => {
      cleanup();
      URL.revokeObjectURL(objectUrl);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    video.addEventListener('loadeddata', onReady, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
    video.src = objectUrl;
    video.load();
  });
}

/**
 * Simulated Drone / Remote Uplink page (`/drone`).
 * Lets Laptop A upload a video (or use live camera) and stream frames over Wi-Fi
 * to Laptop B, which receives them and auto-starts 3D reconstruction.
 */
export function DroneUplinkPage() {
  const status = useApiStatus();
  const reachable = status.state === 'ready' || status.state === 'not-ready';
  const { session, signedIn, signOut } = useSession(reachable);

  const fileInputId = useId();
  const missionInputId = useId();
  const fpsSelectId = useId();

  const [mode, setMode] = useState<SourceMode>('video');
  const [missionName, setMissionName] = useState(defaultMissionName);
  const [fps, setFps] = useState<number>(1);
  const [compute] = useState<ComputeTarget>('local');
  const [autoStart, setAutoStart] = useState(true);

  const [selection, setSelection] = useState<{ check: VideoCheck; file: File } | null>(null);
  const [dragging, setDragging] = useState(false);

  const [busy, setBusy] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);
  const [phaseLabel, setPhaseLabel] = useState('Idle · waiting for source');
  const [sentFrames, setSentFrames] = useState<SentFrame[]>([]);
  const [totalTarget, setTotalTarget] = useState<number | null>(null);
  const [bytesSent, setBytesSent] = useState(0);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [createdMissionId, setCreatedMissionId] = useState<string | null>(null);
  const [startedJob, setStartedJob] = useState<Job | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const cameraRef = useRef<HTMLVideoElement | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const cameraTimerRef = useRef<number | null>(null);
  const activeAssetIdRef = useRef<string | null>(null);
  const previewUrlsRef = useRef<string[]>([]);
  const logSeqRef = useRef(0);

  const pushLog = (text: string) => {
    logSeqRef.current += 1;
    setLogs((prev) => [{ id: logSeqRef.current, time: nowStamp(), text }, ...prev].slice(0, 40));
  };

  const clearPreviews = () => {
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current = [];
  };

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (cameraTimerRef.current !== null) clearInterval(cameraTimerRef.current);
      cameraStreamRef.current?.getTracks().forEach((t) => {
        t.stop();
      });
      clearPreviews();
    };
  }, []);

  const chooseFile = (files: FileList | null) => {
    const file = files?.[0];
    setError(null);
    setSelection(file ? { check: checkVideoFile(file, MAX_UPLOAD_BYTES), file } : null);
  };

  const resetRunState = () => {
    clearPreviews();
    setSentFrames([]);
    setTotalTarget(null);
    setBytesSent(0);
    setLogs([]);
    setError(null);
    setCreatedMissionId(null);
    setStartedJob(null);
  };

  /** Stream frames extracted from the uploaded video file one-by-one to Laptop B. */
  const streamVideoFrames = async () => {
    if (!selection?.check.ok || busy) return;
    const file = selection.file;
    const abort = new AbortController();
    abortRef.current = abort;
    resetRunState();
    setBusy(true);
    setPhaseLabel('Decoding video in browser…');

    let videoEl: HTMLVideoElement | null = null;
    try {
      videoEl = await loadVideoElement(file, abort.signal);
      const duration =
        Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 10;
      const desired = Math.min(MAX_STREAM_FRAMES, Math.max(4, Math.round(duration * fps)));
      const step = duration / desired;
      const times = Array.from({ length: desired }, (_, i) => Math.min(duration - 0.05, i * step));

      setTotalTarget(times.length);
      pushLog(`Loaded ${file.name} (${duration.toFixed(1)}s) -> extracting ${times.length} frames`);

      const name = missionName.trim() || defaultMissionName();
      const created = await ingest.createSession({
        missionName: name,
        expectedFrames: times.length,
        fps,
        sourceName: file.name,
      });
      setCreatedMissionId(created.mission.id);
      activeAssetIdRef.current = created.asset.id;
      pushLog(`Connected to Ground Station · mission ${created.mission.id.slice(0, 8)}`);

      const canvas = document.createElement('canvas');
      let totalBytes = 0;

      for (let i = 0; i < times.length; i += 1) {
        const t = times[i] ?? 0;
        setPhaseLabel(`Streaming frame ${i + 1} / ${times.length} to Ground Station…`);
        await seekVideo(videoEl, t, abort.signal);
        drawScaledFrame(videoEl, canvas);
        const blob = await canvasToJpeg(canvas);
        const ack = await ingest.pushFrame(
          created.asset.id,
          blob,
          t,
          Math.round(t * 30),
          abort.signal,
        );
        totalBytes += ack.bytes_received;
        setBytesSent(totalBytes);

        const previewUrl = URL.createObjectURL(blob);
        previewUrlsRef.current.push(previewUrl);
        setSentFrames((prev) => [
          ...prev,
          { number: ack.frame_number, t, bytes: ack.bytes_received, previewUrl },
        ]);
        pushLog(
          `Frame #${ack.frame_number} (${ack.width}x${ack.height}, ${formatBytes(ack.bytes_received)}, t=${t.toFixed(1)}s) -> OK`,
        );
        await wait(STREAM_PACE_MS, abort.signal);
      }

      setPhaseLabel('Finalising uplink & starting 3D reconstruction…');
      const done = await ingest.completeSession(created.asset.id, {
        autoStart,
        pipeline: 'standard',
        compute,
        fps,
      });
      setStartedJob(done.job);
      setPhaseLabel(
        done.job
          ? `Uplink complete · GPU job queued (${done.job.id.slice(0, 8)})`
          : 'Uplink complete · frames ready on Ground Station',
      );
      pushLog(
        done.job
          ? `Ground Station auto-started reconstruction job ${done.job.id.slice(0, 8)}`
          : 'Ground Station saved all frames.',
      );
    } catch (e) {
      if (abort.signal.aborted) {
        setPhaseLabel('Stream cancelled');
        pushLog('Transmission cancelled by operator.');
      } else {
        const msg =
          e instanceof ApiError || e instanceof Error ? e.message : 'Frame uplink failed.';
        setError(msg);
        setPhaseLabel('Uplink failed');
        pushLog(`Error: ${msg}`);
      }
    } finally {
      if (videoEl) {
        URL.revokeObjectURL(videoEl.src);
        videoEl.removeAttribute('src');
      }
      abortRef.current = null;
      activeAssetIdRef.current = null;
      setBusy(false);
    }
  };

  /** Upload full video file directly in chunks and auto-start reconstruction once validated. */
  const uploadFullVideoDirect = async () => {
    if (!selection?.check.ok || busy) return;
    const file = selection.file;
    const abort = new AbortController();
    abortRef.current = abort;
    resetRunState();
    setBusy(true);
    setPhaseLabel('Uploading full video file to Ground Station…');

    try {
      const name = missionName.trim() || defaultMissionName();
      const mission = await missions.create(name);
      setCreatedMissionId(mission.id);
      pushLog(`Created mission ${mission.id.slice(0, 8)} on Ground Station`);

      const asset = await assets.register(mission.id, file);
      await uploadFile(asset.id, file, 0, {
        signal: abort.signal,
        onProgress: (sent, total) => {
          setBytesSent(sent);
          const pct = Math.round((sent / Math.max(total, 1)) * 100);
          setPhaseLabel(`Uploading video (${pct}%) · ${formatBytes(sent)} / ${formatBytes(total)}`);
        },
      });
      pushLog(`Uploaded ${file.name} (${formatBytes(file.size)}) -> waiting for validation`);
      setPhaseLabel('Waiting for Ground Station preflight validation…');

      let current = await assets.get(asset.id, abort.signal);
      while (current.status === 'validating') {
        await wait(1000, abort.signal);
        current = await assets.get(asset.id, abort.signal);
      }
      if (current.status !== 'ready') {
        throw new Error(current.error ?? `Video validation ended with status "${current.status}".`);
      }
      pushLog('Ground Station preflight complete.');

      if (autoStart) {
        const job = await jobs.create(mission.id, 'standard', compute, fps);
        setStartedJob(job);
        setPhaseLabel(`Upload complete · GPU job queued (${job.id.slice(0, 8)})`);
        pushLog(`Ground Station started reconstruction job ${job.id.slice(0, 8)}`);
      } else {
        setPhaseLabel('Video uploaded & validated on Ground Station');
      }
    } catch (e) {
      if (!abort.signal.aborted) {
        const msg =
          e instanceof ApiError || e instanceof Error ? e.message : 'Video upload failed.';
        setError(msg);
        setPhaseLabel('Upload failed');
        pushLog(`Error: ${msg}`);
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  /** Live webcam capture mode for Laptop A simulating a live drone camera feed. */
  const startLiveCamera = async () => {
    if (busy || cameraActive) return;
    const devices = navigator.mediaDevices as MediaDevices | undefined;
    if (!devices || typeof devices.getUserMedia !== 'function') {
      setError(
        'Camera access is not available in this browser context (requires localhost or HTTPS).',
      );
      return;
    }
    resetRunState();
    setBusy(true);
    try {
      const stream = await devices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      cameraStreamRef.current = stream;
      if (cameraRef.current) {
        cameraRef.current.srcObject = stream;
        await cameraRef.current.play();
      }

      const name = missionName.trim() || defaultMissionName();
      const created = await ingest.createSession({
        missionName: name,
        fps,
        sourceName: 'live-drone-camera.jpg',
      });
      setCreatedMissionId(created.mission.id);
      activeAssetIdRef.current = created.asset.id;
      setCameraActive(true);
      setPhaseLabel('Live camera streaming frames to Ground Station…');
      pushLog(`Live camera uplink started -> mission ${created.mission.id.slice(0, 8)}`);

      const canvas = document.createElement('canvas');
      let frameIdx = 0;
      let sending = false;

      const captureAndSend = async () => {
        if (sending || !cameraRef.current || !activeAssetIdRef.current) return;
        if (frameIdx >= MAX_STREAM_FRAMES) {
          await stopLiveCameraAndFinish();
          return;
        }
        sending = true;
        try {
          const t = frameIdx / Math.max(fps, 0.1);
          drawScaledFrame(cameraRef.current, canvas);
          const blob = await canvasToJpeg(canvas);
          const ack = await ingest.pushFrame(activeAssetIdRef.current, blob, t, frameIdx * 30);
          frameIdx += 1;
          setBytesSent((b) => b + ack.bytes_received);
          const previewUrl = URL.createObjectURL(blob);
          previewUrlsRef.current.push(previewUrl);
          setSentFrames((prev) => [
            ...prev,
            { number: ack.frame_number, t, bytes: ack.bytes_received, previewUrl },
          ]);
          pushLog(`Live frame #${ack.frame_number} (${formatBytes(ack.bytes_received)}) -> OK`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Failed to send live frame.';
          setError(msg);
          pushLog(`Error: ${msg}`);
        } finally {
          sending = false;
        }
      };

      const intervalMs = Math.max(250, Math.round(1000 / fps));
      cameraTimerRef.current = window.setInterval(() => {
        void captureAndSend();
      }, intervalMs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not open camera.';
      setError(msg);
      setBusy(false);
    }
  };

  const stopLiveCameraAndFinish = async () => {
    if (cameraTimerRef.current !== null) {
      clearInterval(cameraTimerRef.current);
      cameraTimerRef.current = null;
    }
    cameraStreamRef.current?.getTracks().forEach((t) => {
      t.stop();
    });
    cameraStreamRef.current = null;
    setCameraActive(false);

    const assetId = activeAssetIdRef.current;
    activeAssetIdRef.current = null;
    if (!assetId) {
      setBusy(false);
      return;
    }

    setPhaseLabel('Finalising live stream & starting 3D reconstruction…');
    try {
      const done = await ingest.completeSession(assetId, {
        autoStart,
        pipeline: 'standard',
        compute,
        fps,
      });
      setStartedJob(done.job);
      setPhaseLabel(
        done.job
          ? `Live stream finished · GPU job queued (${done.job.id.slice(0, 8)})`
          : 'Live stream finished · frames saved on Ground Station',
      );
      pushLog(
        done.job
          ? `Ground Station auto-started job ${done.job.id.slice(0, 8)}`
          : 'Ground Station saved live frames.',
      );
    } catch (e) {
      const msg =
        e instanceof ApiError || e instanceof Error ? e.message : 'Could not finish stream.';
      setError(msg);
      setPhaseLabel('Could not finish live stream');
    } finally {
      setBusy(false);
    }
  };

  const cancelStream = () => {
    abortRef.current?.abort();
  };

  const latestFrame = sentFrames.at(-1) ?? null;

  return (
    <>
      <header className="mx-auto flex min-h-24 max-w-page flex-wrap items-center justify-between gap-4 px-4 py-6 sm:px-6">
        <a href="/" className="flex items-baseline gap-3">
          <span className="text-2xl font-semibold tracking-tight">NAZAR</span>
          <Tag tone="mint">Drone Uplink</Tag>
        </a>
        <div className="flex flex-wrap items-center gap-3">
          <ApiStatusBadge status={status} />
          <a
            href={createdMissionId ? `/?mission=${createdMissionId}` : '/'}
            className="rounded-pill px-4 py-2 text-sm font-medium text-slate hover:bg-mist hover:text-carbon"
          >
            Open Ground Station
          </a>
          {session.state === 'signed-in' && (
            <Button variant="ghost" className="py-2" onClick={() => void signOut()}>
              Sign out
            </Button>
          )}
        </div>
      </header>

      <main className="mx-auto flex max-w-page flex-col gap-8 px-4 pb-20 sm:px-6">
        <section className="flex flex-col gap-3 pt-2">
          <span className="mono-label text-slate">Simulated Drone Telemetry · Wi-Fi Uplink</span>
          <h1 className="heading text-3xl sm:text-4xl">Send drone frames to Ground Station</h1>
          <p className="max-w-2xl text-slate">
            Run this page on Laptop A to simulate an aerial drone transmitting landscape frames over
            Wi-Fi to the NAZAR GPU pipeline on Laptop B.
          </p>
        </section>

        {session.state !== 'signed-in' ? (
          session.state === 'setup' || session.state === 'signed-out' ? (
            <div className="max-w-lg">
              <AuthCard mode={session.state} onSignedIn={signedIn} />
            </div>
          ) : (
            <Card>
              <p className="text-slate">Connecting to Ground Station API…</p>
            </Card>
          )
        ) : (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <div className="flex flex-col gap-6">
              <Card className="flex flex-col gap-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="mono-label text-slate">Uplink Source</span>
                  <div className="flex gap-1 rounded-pill bg-mist p-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setMode('video');
                      }}
                      className={`rounded-pill px-3 py-1.5 text-xs font-medium transition-colors ${
                        mode === 'video' ? 'bg-carbon text-paper' : 'text-slate hover:text-carbon'
                      }`}
                    >
                      Video Upload
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setMode('camera');
                      }}
                      className={`rounded-pill px-3 py-1.5 text-xs font-medium transition-colors ${
                        mode === 'camera' ? 'bg-carbon text-paper' : 'text-slate hover:text-carbon'
                      }`}
                    >
                      Live Camera
                    </button>
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <label htmlFor={missionInputId} className="mono-label text-slate">
                    Mission name
                  </label>
                  <input
                    id={missionInputId}
                    value={missionName}
                    disabled={busy}
                    maxLength={120}
                    onChange={(e) => {
                      setMissionName(e.target.value);
                    }}
                    className="rounded-button-sm border-[1.5px] border-ash bg-paper px-4 py-2.5 focus:border-carbon"
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="flex flex-col gap-1">
                    <label htmlFor={fpsSelectId} className="mono-label text-slate">
                      Capture rate
                    </label>
                    <select
                      id={fpsSelectId}
                      value={fps}
                      disabled={busy}
                      onChange={(e) => {
                        setFps(Number(e.target.value));
                      }}
                      className="rounded-button-sm border-[1.5px] border-ash bg-paper px-3 py-2.5 focus:border-carbon"
                    >
                      <option value={0.5}>0.5 fps (slow)</option>
                      <option value={1}>1 fps (standard)</option>
                      <option value={2}>2 fps (dense)</option>
                      <option value={4}>4 fps (fast orbit)</option>
                    </select>
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 self-end pb-2 text-sm">
                    <input
                      type="checkbox"
                      checked={autoStart}
                      disabled={busy}
                      onChange={(e) => {
                        setAutoStart(e.target.checked);
                      }}
                      className="h-4 w-4 accent-carbon"
                    />
                    <span>Auto-start 3D job</span>
                  </label>
                </div>

                {mode === 'video' ? (
                  <div className="flex flex-col gap-4" data-testid="drone-video-upload">
                    <label
                      htmlFor={fileInputId}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragging(true);
                      }}
                      onDragLeave={() => {
                        setDragging(false);
                      }}
                      onDrop={(event: DragEvent<HTMLLabelElement>) => {
                        event.preventDefault();
                        setDragging(false);
                        chooseFile(event.dataTransfer.files);
                      }}
                      className={`flex cursor-pointer flex-col items-start gap-2 rounded-card-sm border-[1.5px] border-dashed p-5 transition-colors ${
                        dragging ? 'border-carbon bg-mint' : 'border-ash bg-mist hover:border-slate'
                      }`}
                    >
                      <span className="mono-label text-slate">Video Upload · Landscape clip</span>
                      <span className="text-base font-medium">
                        Drop a drone video here, or browse
                      </span>
                      <span className="text-xs text-slate">
                        {VIDEO_EXTENSIONS.join(', ').toUpperCase()} up to{' '}
                        {formatBytes(MAX_UPLOAD_BYTES)}.
                      </span>
                      <input
                        id={fileInputId}
                        type="file"
                        disabled={busy}
                        accept={`video/*,${VIDEO_EXTENSIONS.map((e) => `.${e}`).join(',')}`}
                        className="sr-only"
                        onChange={(e) => {
                          chooseFile(e.target.files);
                        }}
                      />
                    </label>

                    {selection && !selection.check.ok && (
                      <p
                        role="alert"
                        className="rounded-button bg-carbon px-4 py-3 text-sm text-paper"
                      >
                        {selection.check.error}
                      </p>
                    )}

                    {selection?.check.ok && (
                      <div className="rounded-card-sm bg-mist p-3 font-mono text-xs">
                        <div className="font-medium break-all">{selection.check.name}</div>
                        <div className="mt-1 text-slate">
                          {formatBytes(selection.check.sizeBytes)} · ready to transmit
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap gap-3">
                      <Button
                        disabled={!selection?.check.ok || busy}
                        onClick={() => void streamVideoFrames()}
                      >
                        Stream Frames to Ground Station
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={!selection?.check.ok || busy}
                        onClick={() => void uploadFullVideoDirect()}
                      >
                        Upload Full Video
                      </Button>
                      {busy && (
                        <Button variant="ghost" onClick={cancelStream}>
                          Cancel
                        </Button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-4">
                    <div className="overflow-hidden rounded-card-sm bg-carbon">
                      <video
                        ref={cameraRef}
                        muted
                        playsInline
                        className="aspect-video w-full object-cover"
                      />
                    </div>
                    <div className="flex flex-wrap gap-3">
                      {!cameraActive ? (
                        <Button disabled={busy} onClick={() => void startLiveCamera()}>
                          Start Live Camera Stream
                        </Button>
                      ) : (
                        <Button onClick={() => void stopLiveCameraAndFinish()}>
                          Stop &amp; Reconstruct
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {error && (
                  <p role="alert" className="rounded-button bg-carbon px-4 py-3 text-sm text-paper">
                    {error}
                  </p>
                )}
              </Card>
            </div>

            <div className="flex flex-col gap-6">
              <Card className="flex flex-col gap-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="mono-label text-slate">Live Transmission Feed</span>
                  <Tag tone={startedJob ? 'mint' : busy ? 'carbon' : 'mist'}>
                    {startedJob ? 'Job queued' : busy ? 'Transmitting' : 'Standby'}
                  </Tag>
                </div>

                <div className="flex flex-col gap-2">
                  <div className="flex justify-between gap-4 text-sm">
                    <span>{phaseLabel}</span>
                    <span className="font-mono text-xs">{formatBytes(bytesSent)} sent</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-tag bg-mist">
                    <div
                      className={`h-full rounded-tag bg-carbon transition-[width] ${
                        busy && totalTarget === null ? 'w-1/3 animate-pulse' : ''
                      }`}
                      style={{
                        width:
                          totalTarget !== null
                            ? `${Math.min(100, (sentFrames.length / Math.max(totalTarget, 1)) * 100)}%`
                            : startedJob
                              ? '100%'
                              : '0%',
                      }}
                    />
                  </div>
                </div>

                <div className="overflow-hidden rounded-card-sm bg-mist">
                  {latestFrame ? (
                    <div className="relative">
                      <img
                        src={latestFrame.previewUrl}
                        alt={`Transmitted frame ${latestFrame.number}`}
                        className="aspect-video w-full object-contain bg-carbon"
                      />
                      <span className="absolute right-3 bottom-3 rounded-pill bg-carbon/85 px-3 py-1 font-mono text-xs text-paper">
                        Frame #{latestFrame.number} · {latestFrame.t.toFixed(1)}s ·{' '}
                        {formatBytes(latestFrame.bytes)}
                      </span>
                    </div>
                  ) : (
                    <div className="flex aspect-video items-center justify-center p-6 text-center text-sm text-slate">
                      Select a video (or start the camera) to watch individual frames stream to
                      Laptop B.
                    </div>
                  )}
                </div>

                {sentFrames.length > 0 && (
                  <ol className="flex snap-x gap-2 overflow-x-auto pb-2">
                    {sentFrames.map((f) => (
                      <li key={f.number} className="flex shrink-0 snap-start flex-col gap-1">
                        <img
                          src={f.previewUrl}
                          alt={`Frame ${f.number}`}
                          className="h-16 w-auto rounded-button bg-carbon object-cover"
                        />
                        <span className="font-mono text-[10px] text-slate">
                          #{f.number} · {f.t.toFixed(1)}s
                        </span>
                      </li>
                    ))}
                  </ol>
                )}

                {createdMissionId && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-card-sm bg-mint p-4">
                    <div className="text-sm">
                      <strong>Ground Station Synced:</strong>{' '}
                      {startedJob
                        ? 'Reconstruction running automatically on Laptop B.'
                        : 'Mission created on Laptop B.'}
                    </div>
                    <a
                      href={`/?mission=${createdMissionId}`}
                      className="rounded-pill bg-carbon px-4 py-2 text-xs font-medium text-paper"
                    >
                      View on Ground Station
                    </a>
                  </div>
                )}

                <div className="flex flex-col gap-2">
                  <span className="mono-label text-slate">Uplink Log</span>
                  <div className="max-h-44 overflow-y-auto rounded-card-sm bg-carbon p-3 font-mono text-xs text-paper">
                    {logs.length === 0 ? (
                      <div className="text-smoke">No frames transmitted yet.</div>
                    ) : (
                      logs.map((entry) => (
                        <div key={entry.id} className="py-0.5">
                          <span className="text-mint">[{entry.time}]</span> {entry.text}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </Card>
            </div>
          </div>
        )}
      </main>
    </>
  );
}
