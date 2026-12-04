import type { Asset, ComputeTarget, Job, Mission, PipelineMode } from '@nazar/contracts';
import { API_BASE, ApiError, errorMessage, REQUEST_HEADER, request } from './client';

export interface IngestSessionCreated {
  mission: Mission;
  asset: Asset;
}

export interface IngestFrameAck {
  asset: Asset;
  frame_number: number;
  bytes_received: number;
  width: number;
  height: number;
}

export interface IngestCompleteResponse {
  mission: Mission;
  asset: Asset;
  job: Job | null;
}

export const ingest = {
  createSession: (params: {
    missionName: string;
    expectedFrames?: number | undefined;
    fps: number;
    sourceName: string;
  }) =>
    request<IngestSessionCreated>('POST', '/api/ingest/sessions', {
      mission_name: params.missionName,
      expected_frames: params.expectedFrames,
      fps: params.fps,
      source_name: params.sourceName,
    }),

  async pushFrame(
    assetId: string,
    jpegBlob: Blob,
    t: number,
    frameIndex: number,
    signal?: AbortSignal,
  ): Promise<IngestFrameAck> {
    const query = new URLSearchParams({
      t: t.toFixed(4),
      frame_index: String(frameIndex),
    });
    const init: RequestInit = {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        ...REQUEST_HEADER,
        'Content-Type': 'image/jpeg',
      },
      body: jpegBlob,
    };
    if (signal) init.signal = signal;
    const response = await fetch(
      `${API_BASE}/api/ingest/sessions/${assetId}/frames?${query}`,
      init,
    );
    const payload: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      throw new ApiError(
        response.status,
        errorMessage(payload, `Frame upload failed (${response.status}).`),
        payload,
      );
    }
    return payload as IngestFrameAck;
  },

  completeSession: (
    assetId: string,
    params: {
      autoStart: boolean;
      pipeline?: PipelineMode;
      compute?: ComputeTarget;
      fps?: number | undefined;
    },
  ) =>
    request<IngestCompleteResponse>('POST', `/api/ingest/sessions/${assetId}/complete`, {
      auto_start: params.autoStart,
      pipeline: params.pipeline ?? 'standard',
      compute: params.compute ?? 'local',
      fps: params.fps,
    }),
};
