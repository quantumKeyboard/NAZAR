import type { Mission } from '@nazar/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { missions as api } from './missions';

const ACTIVE_POLL_MS = 700;
const LIST_POLL_MS = 2500;
const PARAM = 'mission';

/** The selected mission lives in the URL so a reload or shared link reopens it. */
function missionFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get(PARAM);
}

function writeMissionToUrl(id: string | null) {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set(PARAM, id);
  else url.searchParams.delete(PARAM);
  window.history.replaceState(null, '', url);
}

/** The signed-in operator's missions, the selected one, and live validation/uplink polling. */
export function useMissions(enabled: boolean) {
  const [list, setList] = useState<Mission[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(missionFromUrl);
  const [error, setError] = useState<string | null>(null);
  const knownIds = useRef<Set<string> | null>(null);

  const load = useCallback((signal?: AbortSignal, silent = false) => {
    api
      .list(signal)
      .then((rows) => {
        const prevKnown = knownIds.current;
        knownIds.current = new Set(rows.map((m) => m.id));
        const incoming = prevKnown
          ? rows.find(
              (m) => !prevKnown.has(m.id) && m.video?.progress?.phase === 'receiving_frames',
            )
          : undefined;
        setList(rows);
        setError(null);
        setSelectedId((id) => {
          if (incoming) return incoming.id;
          return id && rows.some((m) => m.id === id) ? id : (rows[0]?.id ?? null);
        });
      })
      .catch(() => {
        if (!signal?.aborted && !silent) setError('Missions could not be loaded.');
      });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    load(controller.signal);
    const listTimer = setInterval(() => {
      load(undefined, true);
    }, LIST_POLL_MS);
    return () => {
      controller.abort();
      clearInterval(listTimer);
    };
  }, [enabled, load]);

  useEffect(() => {
    if (enabled && list) writeMissionToUrl(selectedId);
  }, [enabled, list, selectedId]);

  const visible = enabled ? list : null;
  const selected = visible?.find((m) => m.id === selectedId) ?? null;
  const validating = selected?.video?.status === 'validating';
  const receiving =
    selected?.video?.status === 'uploading' &&
    selected.video.progress?.phase === 'receiving_frames';

  useEffect(() => {
    if ((!validating && !receiving) || !selectedId) return;
    const timer = setInterval(() => {
      api
        .get(selectedId)
        .then((m) => {
          setList((rows) => rows?.map((r) => (r.id === m.id ? m : r)) ?? rows);
        })
        .catch(() => undefined);
    }, ACTIVE_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [validating, receiving, selectedId]);

  const create = useCallback(async (name: string) => {
    const mission = await api.create(name);
    knownIds.current?.add(mission.id);
    setList((rows) => [mission, ...(rows ?? [])]);
    setSelectedId(mission.id);
  }, []);

  return { list: visible, selected, select: setSelectedId, create, refresh: load, error };
}
