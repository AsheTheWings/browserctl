import { LoaderCircle, Maximize, Monitor, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { apiPath, errorMessage, segment, socketBase, type State } from './api.ts';
import { Button } from './ui/button.tsx';

export interface Preview {
  id: string;
  title: string;
  view: 'vnc' | 'window' | 'screencast' | 'recording';
  sessionId?: string;
  description?: string;
  fullscreen?: boolean;
  canTakeover?: boolean;
  takeover?: boolean;
  onFinished?: () => void;
}

const LIVE_EDGE_LAG_SECONDS = 1.5;
const LIVE_EDGE_TARGET_SECONDS = 0.3;
const MAX_INIT_BYTES = 256 * 1024;
const BUFFER_BEHIND_SECONDS = 2;
const BUFFER_TRIM_THRESHOLD_SECONDS = 4;

function avc1MimeType(data: Uint8Array): string | undefined {
  for (let i = 0; i + 8 <= data.length; i++) {
    if (data[i] === 0x61 && data[i + 1] === 0x76 && data[i + 2] === 0x63 && data[i + 3] === 0x43 && data[i + 4] === 1) {
      const hex = (byte: number) => byte.toString(16).padStart(2, '0');
      return `video/mp4; codecs="avc1.${hex(data[i + 5]!)}${hex(data[i + 6]!)}${hex(data[i + 7]!)}"`;
    }
  }
  return undefined;
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array<ArrayBuffer> {
  const combined = new Uint8Array(first.byteLength + second.byteLength);
  combined.set(first, 0);
  combined.set(second, first.byteLength);
  return combined;
}

function waitForUpdateEnd(buffer: SourceBuffer): Promise<void> {
  if (!buffer.updating) return Promise.resolve();
  return new Promise((resolve) => {
    buffer.addEventListener('updateend', () => resolve(), { once: true });
  });
}

export function isPreviewEnded(preview: Preview, state: State | undefined): boolean {
  if (!state || preview.view === 'recording') return false;
  const session = state.sessions.find((entry) => entry.id === preview.id);
  if (preview.view === 'vnc') return !session || (session.state !== 'ready' && session.state !== 'saving');
  if (preview.view === 'window') return !session || session.state !== 'ready';
  return (!session || session.state !== 'ready') && !state.watched.some((entry) => entry.id === preview.id);
}

function Stream({ id, focused = false, ended = false, onEnded }: { id: string; focused?: boolean; ended?: boolean; onEnded?: () => void }) {
  const image = useRef<HTMLImageElement>(null);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  const [frames, setFrames] = useState<'waiting' | 'live' | 'closed'>(() => (ended ? 'closed' : 'waiting'));
  useEffect(() => {
    if (ended) {
      setFrames('closed');
      return;
    }
    const connection = new WebSocket(`${socketBase}/screencast/${segment(id)}?stream=${focused ? 'focused' : 'grid'}`);
    connection.binaryType = 'blob';
    let frame: string | undefined;
    let closed = false;
    let shown = false;
    connection.onmessage = ({ data }: MessageEvent<Blob>) => {
      if (!image.current || closed) return;
      if (frame) URL.revokeObjectURL(frame);
      frame = URL.createObjectURL(data);
      image.current.src = frame;
      if (!shown) {
        shown = true;
        setFrames('live');
      }
    };
    connection.onclose = () => {
      if (!closed) {
        setFrames('closed');
        onEndedRef.current?.();
      }
    };
    return () => {
      closed = true;
      connection.close();
      if (frame) URL.revokeObjectURL(frame);
    };
  }, [id, focused, ended]);
  return (
    <div className={focused ? 'flex min-h-28 items-center justify-center' : 'tile-media relative'}>
      <img ref={image} alt={focused ? 'Live browser view' : ''} className={focused ? 'viewer-media' : ''} hidden={frames !== 'live'} />
      {frames !== 'live' && <span className="absolute text-xs text-muted-foreground inset-0 flex items-center justify-center pointer-events-none">{frames === 'waiting' ? 'Connecting…' : 'Stream ended'}</span>}
    </div>
  );
}

export function BrowserTile({ preview, description, open }: {
  preview: Preview;
  description: string;
  open: (fullscreen: boolean) => void;
}) {
  return (
    <div className="relative overflow-hidden rounded-xl border bg-card transition hover:border-ring focus-within:border-ring">
      <button type="button" onClick={() => open(false)} className="block w-full text-left">
        {preview.view === 'screencast' || preview.view === 'window' ? (
          <Stream id={preview.id} />
        ) : (
          <div className="tile-media flex items-center justify-center text-muted-foreground"><Monitor size={24} aria-hidden /></div>
        )}
        <span className="flex h-9 items-center gap-2 pl-3 pr-10">
          <span className="min-w-0 shrink-0 basis-auto max-w-[55%] truncate text-xs font-medium">{preview.title}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{description}</span>
        </span>
      </button>
      {preview.takeover && (
        <span className="status pointer-events-none absolute top-2 left-2 shadow-sm" data-tone="good">In control</span>
      )}
      <Button variant="ghost" size="icon-sm" className="absolute right-1 bottom-0.5"
        aria-label={`Open ${preview.title} fullscreen`} title="Full screen"
        onClick={() => open(true)}><Maximize aria-hidden /></Button>
    </div>
  );
}

function Vnc({ id, ended = false, onEnded }: { id: string; ended?: boolean; onEnded?: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>(() => (ended ? 'disconnected' : 'connecting'));
  useLayoutEffect(() => {
    host.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (ended) {
      setStatus('disconnected');
      return;
    }
    let active = true;
    let connection: { disconnect(): void; focus(options?: FocusOptions): void } | undefined;
    const url = '/dashboard/novnc/core/rfb.js';
    void import(/* @vite-ignore */ url).then(({ default: RFB }) => {
      if (!active || !host.current) return;
      const view = new RFB(host.current, `${socketBase}/vnc/${segment(id)}`);
      view.scaleViewport = true;
      view.qualityLevel = 9;
      view.focus({ preventScroll: true });
      view.addEventListener('connect', () => {
        if (!active) return;
        setStatus('connected');
        view.focus({ preventScroll: true });
        requestAnimationFrame(() => {
          if (active) view.focus({ preventScroll: true });
        });
      });
      view.addEventListener('disconnect', () => {
        if (!active) return;
        setStatus('disconnected');
        onEndedRef.current?.();
      });
      connection = view;
    }).catch(() => { if (active) setStatus('disconnected'); });
    return () => { active = false; connection?.disconnect(); };
  }, [id, ended]);
  return (
    <div className="relative viewer-vnc-stage">
      <div ref={host} tabIndex={-1} className="viewer-vnc outline-none" />
      {status !== 'connected' && (
        <div role="status" className="absolute inset-0 grid place-items-center bg-card text-sm text-muted-foreground">
          {status === 'connecting' ? 'Connecting to browser window…' : 'Browser window disconnected.'}
        </div>
      )}
    </div>
  );
}

function WindowVideo({ id, ended = false, onEnded }: { id: string; ended?: boolean; onEnded?: () => void }) {
  const player = useRef<HTMLVideoElement>(null);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>(() => (ended ? 'disconnected' : 'connecting'));
  useEffect(() => {
    const video = player.current;
    if (!video) return;
    if (ended) {
      video.pause();
      video.removeAttribute('src');
      video.load();
      setStatus('disconnected');
      return;
    }
    const url = `${apiPath}/sessions/${segment(id)}/window`;
    let disposed = false;
    let objectUrl: string | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const controller = new AbortController();

    const catchUp = () => {
      if (disposed || video.seeking || video.paused || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.buffered.length === 0) return;
      const last = video.buffered.length - 1;
      const edge = video.buffered.end(last);
      if (edge - video.currentTime > LIVE_EDGE_LAG_SECONDS) {
        video.currentTime = Math.max(video.buffered.start(last), edge - LIVE_EDGE_TARGET_SECONDS);
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (video.paused) void video.play().catch(() => undefined);
      catchUp();
    };
    const onLoadedMetadata = () => {
      if (!disposed) void video.play().catch(() => undefined);
    };
    const teardownMedia = () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = undefined;
      }
    };
    const disconnect = (streamEnded = false) => {
      if (disposed) return;
      disposed = true;
      controller.abort();
      void reader?.cancel().catch(() => undefined);
      teardownMedia();
      setStatus('disconnected');
      if (streamEnded) onEndedRef.current?.();
    };
    const onVideoEnded = () => {
      disconnect(true);
    };

    video.addEventListener('timeupdate', catchUp);
    video.addEventListener('playing', catchUp);
    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('ended', onVideoEnded);
    document.addEventListener('visibilitychange', onVisibilityChange);

    if (typeof MediaSource === 'undefined') {
      video.src = url;
    } else {
      const mediaSource = new MediaSource();
      objectUrl = URL.createObjectURL(mediaSource);
      const opened = new Promise<void>((resolve) => {
        mediaSource.addEventListener('sourceopen', () => resolve(), { once: true });
      });
      video.src = objectUrl;
      void (async () => {
        try {
          const response = await fetch(url, { signal: controller.signal });
          if (disposed) return;
          if (!response.ok || !response.body) return disconnect(response.status === 404);
          await opened;
          if (disposed || mediaSource.readyState !== 'open') return;
          reader = response.body.getReader();
          let sourceBuffer: SourceBuffer | undefined;
          let initBytes: Uint8Array<ArrayBuffer> = new Uint8Array(0);
          while (!disposed) {
            const { done, value } = await reader.read();
            if (disposed) return;
            if (done) return disconnect(true);
            if (!value || value.byteLength === 0) continue;
            let chunk: Uint8Array<ArrayBuffer>;
            if (!sourceBuffer) {
              initBytes = concatBytes(initBytes, value);
              const mime = avc1MimeType(initBytes);
              if (!mime) {
                if (initBytes.byteLength > MAX_INIT_BYTES) return disconnect(false);
                continue;
              }
              if (!MediaSource.isTypeSupported(mime) || mediaSource.readyState !== 'open') return disconnect(false);
              sourceBuffer = mediaSource.addSourceBuffer(mime);
              sourceBuffer.mode = 'segments';
              chunk = initBytes;
              initBytes = new Uint8Array(0);
            } else {
              chunk = new Uint8Array(value);
            }
            await waitForUpdateEnd(sourceBuffer);
            if (disposed || mediaSource.readyState !== 'open') return;
            if (sourceBuffer.buffered.length > 0) {
              const start = sourceBuffer.buffered.start(0);
              const trimTo = video.currentTime - BUFFER_BEHIND_SECONDS;
              if (trimTo - start > BUFFER_TRIM_THRESHOLD_SECONDS) {
                sourceBuffer.remove(start, trimTo);
                await waitForUpdateEnd(sourceBuffer);
                if (disposed || mediaSource.readyState !== 'open') return;
              }
            }
            try {
              sourceBuffer.appendBuffer(chunk);
            } catch (error) {
              if (error instanceof DOMException && error.name === 'QuotaExceededError' && sourceBuffer.buffered.length > 0) {
                const start = sourceBuffer.buffered.start(0);
                const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
                const trimTo = Math.max(start + BUFFER_BEHIND_SECONDS, end - BUFFER_BEHIND_SECONDS);
                if (trimTo > start) {
                  sourceBuffer.remove(start, trimTo);
                  await waitForUpdateEnd(sourceBuffer);
                  if (disposed || mediaSource.readyState !== 'open') return;
                  sourceBuffer.appendBuffer(chunk);
                } else {
                  return disconnect(false);
                }
              } else {
                throw error;
              }
            }
            await waitForUpdateEnd(sourceBuffer);
            catchUp();
          }
        } catch {
          disconnect(true);
        }
      })();
    }

    return () => {
      disposed = true;
      controller.abort();
      void reader?.cancel().catch(() => undefined);
      video.removeEventListener('timeupdate', catchUp);
      video.removeEventListener('playing', catchUp);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('ended', onVideoEnded);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      teardownMedia();
    };
  }, [id, ended]);
  return (
    <div className="relative viewer-window-stage">
      <video ref={player} aria-label="Live browser window" className="viewer-window" autoPlay muted playsInline
        onPlaying={() => { if (!ended) setStatus('connected'); }} onError={() => setStatus('disconnected')} />
      {status !== 'connected' && (
        <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 bg-card text-sm text-muted-foreground">
          {status === 'connecting' && <LoaderCircle size={16} className="motion-safe:animate-spin" aria-hidden />}
          {status === 'connecting' ? 'Starting live video…' : 'Browser window disconnected.'}
        </div>
      )}
    </div>
  );
}

export function Viewer({ preview, ended = false, takeover, close, onStreamEnded, change }: {
  preview: Preview;
  ended?: boolean;
  takeover?: boolean;
  close: () => void;
  onStreamEnded?: () => void;
  change: (path: string) => Promise<unknown>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [busyAction, setBusyAction] = useState<'save' | 'discard'>();
  const [takeoverBusy, setTakeoverBusy] = useState<'start' | 'release'>();
  const [inControl, setInControl] = useState(Boolean(takeover ?? preview.takeover));
  const busy = busyAction !== undefined || takeoverBusy !== undefined;
  const [actionError, setActionError] = useState('');
  const [fullscreen, setFullscreen] = useState(Boolean(preview.fullscreen));
  const [copyStatus, setCopyStatus] = useState('');
  const { sessionId } = preview;
  const canControl = preview.view === 'window' && Boolean(preview.canTakeover);
  const details = [
    sessionId && preview.title !== sessionId ? preview.title : undefined,
    preview.description,
  ].filter(Boolean).join(' · ');
  const inControlRef = useRef(inControl);
  inControlRef.current = inControl;
  const endedRef = useRef(ended);
  endedRef.current = ended;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const closedRef = useRef(false);
  const onStreamEndedRef = useRef(onStreamEnded);
  onStreamEndedRef.current = onStreamEnded;
  const changeRef = useRef(change);
  changeRef.current = change;

  useEffect(() => {
    if (takeover !== undefined && takeoverBusy === undefined) setInControl(takeover);
  }, [takeover, takeoverBusy]);

  const releaseOnExit = useCallback(() => {
    if (!inControlRef.current || endedRef.current) return;
    inControlRef.current = false;
    void changeRef.current(`/sessions/${segment(preview.id)}/takeover/release`).catch(() => undefined);
  }, [preview.id]);

  const finishClose = useCallback((streamEnded = false) => {
    if (closedRef.current) return;
    closedRef.current = true;
    releaseOnExit();
    if (streamEnded && onStreamEndedRef.current) onStreamEndedRef.current();
    else close();
  }, [releaseOnExit, close]);

  const handleClose = useCallback(() => {
    finishClose(false);
  }, [finishClose]);

  const autoClose = useCallback(() => {
    if (busyRef.current) return;
    finishClose(true);
  }, [finishClose]);

  useEffect(() => {
    if (ended) autoClose();
  }, [ended, autoClose]);

  useEffect(() => releaseOnExit, [releaseOnExit]);

  useLayoutEffect(() => {
    const panel = dialog.current;
    panel?.showModal();
    if (preview.view === 'vnc') {
      panel?.querySelector<HTMLElement>('.viewer-vnc')?.focus({ preventScroll: true });
    }
    return () => panel?.close();
  }, [preview.view]);

  useLayoutEffect(() => {
    const target = surface.current;
    if (!fullscreen || !target) return;
    if (!document.fullscreenEnabled) {
      setFullscreen(false);
      return;
    }
    let entered = false;
    let disposed = false;
    const closeOnExit = () => {
      if (entered && document.fullscreenElement !== target) handleClose();
    };
    document.addEventListener('fullscreenchange', closeOnExit);
    void target.requestFullscreen().then(() => {
      if (disposed) return;
      entered = true;
      closeOnExit();
    }, () => {
      if (!disposed) setFullscreen(false);
    });
    return () => {
      disposed = true;
      document.removeEventListener('fullscreenchange', closeOnExit);
    };
  }, [fullscreen, handleClose]);

  useEffect(() => {
    if (!copyStatus) return;
    const timer = window.setTimeout(() => setCopyStatus(''), 2000);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  async function copyId(id: string) {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(id);
      } else {
        const selection = document.createElement('textarea');
        selection.value = id;
        selection.readOnly = true;
        selection.tabIndex = -1;
        selection.className = 'sr-only';
        const focused = document.activeElement;
        dialog.current?.append(selection);
        try {
          selection.select();
          if (!document.execCommand('copy')) throw new Error('Copy refused');
        } finally {
          selection.remove();
          if (focused instanceof HTMLElement) focused.focus();
        }
      }
      setCopyStatus('Copied');
    } catch {
      setCopyStatus('Could not copy');
    }
  }

  async function finish(action: 'save' | 'discard') {
    setBusyAction(action);
    setActionError('');
    try {
      await change(`/sessions/${segment(preview.id)}/${action}`);
      preview.onFinished?.();
      closedRef.current = true;
      close();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function startTakeover() {
    setTakeoverBusy('start');
    setActionError('');
    try {
      await change(`/sessions/${segment(preview.id)}/takeover`);
      setInControl(true);
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setTakeoverBusy(undefined);
    }
  }

  async function releaseTakeover() {
    setTakeoverBusy('release');
    setActionError('');
    try {
      await change(`/sessions/${segment(preview.id)}/takeover/release`);
      setInControl(false);
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setTakeoverBusy(undefined);
    }
  }

  return (
    <dialog ref={dialog} onClose={handleClose}
      onCancel={(event) => {
        if (inControl && !ended) event.preventDefault();
      }}
      aria-labelledby="preview-title"
      onKeyDownCapture={(event) => {
        if (event.key === 'Escape') {
          if (inControl && !ended && document.activeElement?.closest('.viewer-vnc')) return;
          event.preventDefault();
          handleClose();
        }
      }}
      className={preview.view === 'window' || preview.view === 'vnc' ? 'viewer viewer-window-dialog' : 'viewer'}>
      <div ref={surface} className="viewer-surface">
        <h2 id="preview-title" className="sr-only">{preview.title}</h2>
        {!fullscreen && <div className="viewer-header flex items-center justify-between gap-2 border-b px-2 sm:px-3">
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
            {sessionId ? (
              <button type="button" className="min-w-0 shrink-0 max-w-full truncate rounded-sm text-left text-xs font-medium hover:underline"
                aria-label={`Copy session ID ${sessionId}`} title="Copy session ID"
                onClick={() => void copyId(sessionId)}>{sessionId}</button>
            ) : <span className="min-w-0 truncate text-xs font-medium">{preview.title}</span>}
            {details && <span className="min-w-0 truncate text-xs text-muted-foreground" title={details}>{details}</span>}
            {copyStatus && <span role="status" className="shrink-0 text-xs text-muted-foreground">{copyStatus}</span>}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {preview.view === 'vnc' && <>
              <Button size="xs" aria-label="Save as new revision" title="Save as new revision" disabled={busy || ended} onClick={() => void finish('save')}>{busyAction === 'save' ? 'Saving…' : 'Save'}</Button>
              <Button size="xs" variant="outline" disabled={busy || ended} onClick={() => void finish('discard')}>{busyAction === 'discard' ? 'Discarding…' : 'Discard'}</Button>
            </>}
            {canControl && !inControl && (
              <Button size="xs" variant="outline" disabled={busy || ended} onClick={() => void startTakeover()}>
                {takeoverBusy === 'start' ? 'Taking over…' : 'Take over'}
              </Button>
            )}
            {canControl && inControl && <>
              <span className="status shrink-0" data-tone="good">In control</span>
              <Button size="xs" disabled={busy || ended} onClick={() => void releaseTakeover()}>
                {takeoverBusy === 'release' ? 'Handing back…' : 'Hand back'}
              </Button>
            </>}
            {preview.view !== 'recording' && (
              <Button variant="ghost" size="icon-xs" disabled={busy} aria-label="Full screen" title="Full screen" onClick={() => setFullscreen(true)}>
                <Maximize aria-hidden />
              </Button>
            )}
            <Button variant="ghost" size="icon-xs" aria-label="Close viewer" onClick={handleClose}><X aria-hidden /></Button>
          </div>
        </div>}
        <div className="viewer-content relative overflow-auto">
          {preview.view === 'recording' && (
            <div className="recording-stage">
              <video aria-label="Session recording" src={`${apiPath}/recordings/${segment(preview.id)}/video`} controls autoPlay playsInline />
            </div>
          )}
          {preview.view === 'screencast' && <Stream id={preview.id} focused ended={ended} onEnded={autoClose} />}
          {preview.view === 'vnc' && <Vnc id={preview.id} ended={ended} onEnded={autoClose} />}
          {preview.view === 'window' && (inControl ? <Vnc id={preview.id} ended={ended} onEnded={autoClose} /> : <WindowVideo id={preview.id} ended={ended} onEnded={autoClose} />)}
          {!fullscreen && actionError && <p role="alert" className="pointer-events-none absolute inset-x-2 bottom-2 mx-auto w-fit max-w-[calc(100%-1rem)] rounded-md border border-destructive/30 bg-card px-3 py-2 text-xs text-destructive shadow-sm">{actionError}</p>}
        </div>
      </div>
    </dialog>
  );
}
